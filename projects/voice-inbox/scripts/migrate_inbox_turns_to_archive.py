#!/usr/bin/env python3
"""Backfill Inbox-lane (`routed_to = '0_0'`) conversations into the permanent
archive (`~/.pa/conversation-history.jsonl`).

The archive is written by the Telegram bot (`archiveNewTurns` in
projects/telegram-bot/src/conversation.ts); turns the voice-inbox router
placed on the PWA Inbox lane never reached it, so `pa recall`, the nightly
memory-consolidation and the reply-context fetcher cannot see them. This is a
migration of CONTENT, not of history: the ledger's `routed_to` stays exactly
as recorded (placement history is immutable) — what is recovered is the
turns' SEARCHABILITY.

Selection (one archive line-pair per task):
  * `routed_to = '0_0'` AND state terminal (`done`/`failed`/`cancelled`)
  * non-empty `request_text` → a `role: "user"` turn (timestamp = created_at)
  * `result_summary` (else `result_short`) → a `role: "assistant"` turn
    (timestamp = updated_at); a task with no answer text yields only the
    user turn — the request itself is content
  * tasks whose `task.received` payload carries a MACHINE origin
    (`origin: "system"` — the reminder resume; `origin: "orchestration"` —
    the dedicated async-work turn RETIRED 2026-10-28; only historic rows
    carry it) are SKIPPED — machine turns are hidden by design and must
    never become durable knowledge
  * `thread_id` is OMITTED on purpose (no Telegram thread exists and a
    synthetic number could collide with a real one): the archive's own
    consumers treat a missing `thread_id` as optional (recall-store stores
    NULL; scanTailForThreads attributes un-keyed lines to every key,
    which can only suppress a duplicate, never drop a distinct turn).

Idempotent: `~/.pa/inbox-archive-backfill.json` records every task_id whose
turns were written; a second run writes zero new lines. As a belt to the
manifest's braces, a manifest-missed task is additionally deduplicated
against the archive tail by content identity (same tuple
`turnIdentity` computes: role + timestamp + text with empty id columns), so
a lost manifest still cannot double-append.

Append-only under the SAME lock the bot takes: a `<archive>.lock` directory
compatible with proper-lockfile — mkdir acquire, mtime staleness (SAFE_LOCK_
STALE_MS = 30 s, the `safeLockOptions` value), rmdir release, retry budget 10
(`{retries: 10}` in the archiveNewTurns call), no unlocked fallback.

Usage:
    python migrate_inbox_turns_to_archive.py            # dry run — prints the plan
    python migrate_inbox_turns_to_archive.py --apply    # writes lines + manifest

--apply first copies the archive to
`~/.pa/archive/conversation-history-pre-backfill-<YYYY-MM-DD>.jsonl`
(only when the run has lines to write and no same-named backup exists).
PA_HOME env var overrides the ~/.pa root (tests use a temp home).

The ledger is opened READ-ONLY and never modified.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import sys
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

# pa/scripts holds the helpers both packages share; located from this file so the
# import does not depend on cwd or PYTHONPATH.
sys.path.append(str(Path(__file__).resolve().parents[3] / "pa" / "scripts"))
from dir_lock_refusal import _refused_lock_age_ms  # noqa: E402

TERMINAL_STATES = ("done", "failed", "cancelled")
INBOX_LANE_KEY = "0_0"

# The bot's lock: proper-lockfile on the archive with
# safeLockOptions('conversation-archive', {retries: 10, realpath: false})
# — SAFE_LOCK_STALE_MS = 30_000 (pa/src/lib/safe-lock.ts). Faithful
# mkdir-based replica of its on-disk shape (a directory at `<file>.lock`,
# mtime staleness, rmdir release) — the same port route_task.py's
# route_queue_lock carries, with THIS lock's stale/retry values.
ARCHIVE_LOCK_STALE_MS = 30_000
ARCHIVE_LOCK_RETRIES = 10
ARCHIVE_LOCK_MIN_SLEEP_S = 0.05
ARCHIVE_LOCK_MAX_SLEEP_S = 0.5

# The archive tail window scanned for content-identity dedup. Sized well
# beyond a single run's worth of appends (the bot's own tail scan is 64 KB
# for one thread's dedup; a full backfill can exceed that, so this is 8×).
DEDUP_TAIL_BYTES = 512 * 1024


def pa_home() -> str:
    """PA_HOME from env or ~/.pa (same resolution as the other pa python helpers)."""
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def ledger_path(home: str | None = None) -> str:
    return os.path.join(home or pa_home(), "voice-inbox", "ledger.sqlite")


def archive_path(home: str | None = None) -> str:
    return os.path.join(home or pa_home(), "conversation-history.jsonl")


def manifest_path(home: str | None = None) -> str:
    return os.path.join(home or pa_home(), "inbox-archive-backfill.json")


def die(message: str, code: int = 1) -> "NoReturn":  # noqa: F821
    print(f"migrate-inbox: {message}", file=sys.stderr)
    raise SystemExit(code)


def open_ledger_readonly(path: str) -> sqlite3.Connection:
    """Open the existing ledger READ-ONLY (the script never modifies it).

    Same refusal contract as route_task.open_ledger: a missing or schema-less
    file is 'ledger missing', never a create."""
    if not os.path.exists(path):
        die(f"ledger missing: {path}")
    uri = "file:" + Path(path).as_posix() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error as exc:
        die(f"cannot open ledger read-only: {exc}")
    conn.row_factory = sqlite3.Row
    has_tasks = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'"
    ).fetchone()
    if not has_tasks:
        conn.close()
        die("ledger missing: start the server first")
    return conn


# --- Selection (pure; the test drives these against fixture rows) -----------

SELECT_CANDIDATE_TASKS = (
    "SELECT t.task_id, t.state, t.source, t.request_text, t.result_summary,"
    " t.result_short, t.created_at, t.updated_at, t.conversation_id, t.routed_to"
    " FROM tasks t"
    " WHERE t.routed_to = ? AND t.state IN ('done','failed','cancelled')"
    " ORDER BY t.created_at, t.task_id"
)

# A task is machine-authored when ANY of its task.received payloads carries a
# MACHINE origin — the ONE list (async-work-visibility SPEC §2.2): `system`
# (create_conversation_task.py's reminder-resume stamp, incl. backfilled rows)
# and `orchestration` (the dedicated async-work turn, RETIRED 2026-10-28 — no
# writer mints it anymore; the skip stays so historic rows keep out of the
# durable archive). A third machine origin joins this list, never a second
# near-identical query. The column alias stays `has_system_origin` because
# is_backfillable's callers and tests name it; it means "machine-authored",
# not "system specifically".
SELECT_SYSTEM_TASK_IDS = (
    "SELECT DISTINCT e.task_id FROM events e"
    " WHERE e.kind = 'task.received'"
    " AND json_valid(e.payload_json)"
    " AND json_extract(e.payload_json, '$.origin') IN ('system', 'orchestration')"
)


def is_backfillable(task: dict) -> bool:
    """The selection predicate, pure: terminal + routed to the Inbox lane +
    non-empty request text + NOT a machine-authored turn."""
    if task.get("state") not in TERMINAL_STATES:
        return False
    if task.get("routed_to") != INBOX_LANE_KEY:
        return False
    if task.get("has_system_origin"):
        return False
    if not (task.get("request_text") or "").strip():
        return False
    return True


def _archive_ts(raw: str | None) -> str | None:
    """Normalize an ISO timestamp to the archive's `toISOString` shape
    (`…T…….mmmZ`); an unparseable or absent value passes through/None —
    consumers parse epochs defensively and a fabricated stamp would be a lie."""
    if not raw:
        return None
    text = raw.strip()
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return text
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def task_to_turns(task: dict) -> list[dict]:
    """One task → the archive line objects to append, in the bot's line shape
    (role/text/timestamp only — NO thread_id, no synthetic keys)."""
    turns: list[dict] = []
    request = (task.get("request_text") or "").strip()
    ts_created = _archive_ts(task.get("created_at"))
    if request:
        turn = {"role": "user", "text": request}
        if ts_created is not None:
            turn["timestamp"] = ts_created
        elif task.get("created_at"):
            turn["timestamp"] = task["created_at"]
        turns.append(turn)
    answer = (task.get("result_summary") or "").strip() or (task.get("result_short") or "").strip()
    ts_updated = _archive_ts(task.get("updated_at"))
    if answer:
        turn = {"role": "assistant", "text": answer}
        if ts_updated is not None:
            turn["timestamp"] = ts_updated
        elif task.get("updated_at"):
            turn["timestamp"] = task["updated_at"]
        turns.append(turn)
    return turns


def turn_identity(turn: dict) -> tuple:
    """The bot's turnIdentity (conversation.ts): role + timestamp + message_id
    + update_id + text. Backfilled turns carry neither id column, so the two
    middle slots are the empty string — same tuple shape for dedup."""
    return (
        turn.get("role") or "",
        turn.get("timestamp") or "",
        "",  # message_id — never present on a backfilled turn
        "",  # update_id — never present on a backfilled turn
        turn.get("text") or "",
    )


# --- Archive lock (proper-lockfile replica) ---------------------------------

@contextmanager
def archive_lock(path: str) -> Iterator[None]:
    """Acquire the conversation-archive mutex the bot's archiveNewTurns takes;
    release on exit (never throws on release). A >stale-window-old lock dir is
    a dead holder's leftover and is removed; a live holder is waited on for the
    retry budget, then the script FAILS — an unguarded append is precisely the
    silent loss the mutex exists to prevent, so there is no unlocked
    fallback."""
    lock_dir = path + ".lock"
    sleep_s = ARCHIVE_LOCK_MIN_SLEEP_S
    attempts = 0
    while True:
        try:
            os.mkdir(lock_dir)
            break  # acquired
        except (FileExistsError, PermissionError) as refusal:
            age_ms = _refused_lock_age_ms(lock_dir, refusal)
            held = age_ms is not None  # None: released between mkdir and stat — retry now
            if held and age_ms > ARCHIVE_LOCK_STALE_MS:
                shutil.rmtree(lock_dir, ignore_errors=True)  # dead holder: steal
                held = False
            if held:
                if attempts >= ARCHIVE_LOCK_RETRIES:
                    die("conversation archive is locked by another writer (live lock "
                        f"held past {ARCHIVE_LOCK_RETRIES} retries); not appending "
                        "unguarded — rerun once the other writer finishes")
                time.sleep(sleep_s)
                sleep_s = min(sleep_s * 2, ARCHIVE_LOCK_MAX_SLEEP_S)
            attempts += 1
            if attempts > ARCHIVE_LOCK_RETRIES * 3:
                die("conversation archive lock kept racing (vanished/stale repeatedly); "
                    "not appending unguarded — rerun")
    try:
        yield
    finally:
        try:
            os.rmdir(lock_dir)
        except OSError:
            pass  # stolen by a stale-check or already gone


# --- Manifest ----------------------------------------------------------------

def load_manifest(path: str) -> dict:
    """`{"version": 1, "tasks": {task_id: {...}}, "last_apply": <iso>}`.
    A corrupt manifest is a hard stop — it is the idempotency record, and
    guessing around it is exactly how double-appends happen."""
    if not os.path.exists(path):
        return {"version": 1, "tasks": {}, "last_apply": None}
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError) as exc:
        die(f"manifest at {path} is corrupt ({exc}); refusing to guess — "
            "restore it or remove it to rebuild from the archive")
    if not isinstance(data, dict) or not isinstance(data.get("tasks"), dict):
        die(f"manifest at {path} has an unexpected shape; refusing to guess")
    return data


def save_manifest(path: str, manifest: dict) -> None:
    tmp = path + ".tmp"
    Path(tmp).write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
                         encoding="utf-8")
    os.replace(tmp, path)


# --- Archive tail identity scan ----------------------------------------------

def tail_identities(path: str) -> set:
    """turnIdentity tuples already present in the archive tail — the
    second-layer dedup when the manifest missed a write (or an identical turn
    was archived by another path). Bounded read of the newest
    DEDUP_TAIL_BYTES, mirroring the bot's own tail-scan convention."""
    out: set = set()
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > DEDUP_TAIL_BYTES:
                fh.seek(size - DEDUP_TAIL_BYTES)
            raw = fh.read().decode("utf-8", errors="replace")
        # Discard a possible partial first line when the read started mid-line.
        start = raw.find("\n")
        if start == -1:
            return out
        for line in raw[start + 1:].splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                turn = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(turn, dict):
                out.add(turn_identity(turn))
    except FileNotFoundError:
        pass
    return out


def backup_archive(archive: str, home: str, today: str) -> str | None:
    """Copy the archive to `~/.pa/archive/conversation-history-pre-backfill-
    <date>.jsonl` before the first --apply. Returns the backup path, or None
    when there is nothing to back up / a same-named backup already exists."""
    if not os.path.exists(archive):
        return None
    dest_dir = os.path.join(home, "archive")
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, f"conversation-history-pre-backfill-{today}.jsonl")
    if os.path.exists(dest):
        return dest  # a previous same-day apply already made it — keep it
    shutil.copyfile(archive, dest)
    return dest


def build_plan(home: str) -> dict:
    """Everything the dry run prints and --apply consumes. Pure reads."""
    ledger = ledger_path(home)
    conn = open_ledger_readonly(ledger)
    try:
        rows = [dict(r) for r in conn.execute(SELECT_CANDIDATE_TASKS, (INBOX_LANE_KEY,)).fetchall()]
        has_events = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'"
        ).fetchone()
        system_ids: set = set()
        if has_events:
            system_ids = {r["task_id"] for r in conn.execute(SELECT_SYSTEM_TASK_IDS).fetchall()}
        for task in rows:
            task["has_system_origin"] = 1 if task["task_id"] in system_ids else 0
    finally:
        conn.close()

    selected = [t for t in rows if is_backfillable(t)]
    skipped = {
        "system_origin": sum(1 for t in rows if t.get("has_system_origin")),
        "empty_request_text": sum(1 for t in rows
                                 if not t.get("has_system_origin")
                                 and not (t.get("request_text") or "").strip()),
        "other": max(0, len(rows) - len(selected)
                     - sum(1 for t in rows
                           if t.get("has_system_origin")
                           or not (t.get("request_text") or "").strip())),
    }
    manifest = load_manifest(manifest_path(home))
    written = set(manifest["tasks"].keys())
    new_tasks = [t for t in selected if t["task_id"] not in written]
    already = len(selected) - len(new_tasks)

    lines: list[dict] = []
    for task in new_tasks:
        lines.extend(task_to_turns(task))
    return {
        "ledger": ledger,
        "archive": archive_path(home),
        "manifest_path": manifest_path(home),
        "rows_scanned": len(rows),
        "tasks_selected": len(selected),
        "tasks_already_written": already,
        "tasks_new": len(new_tasks),
        "lines_to_add": len(lines),
        "skipped": skipped,
        "new_tasks": new_tasks,
        "lines": lines,
        "manifest": manifest,
    }


def print_plan(plan: dict) -> None:
    print(f"ledger            : {plan['ledger']}")
    print(f"archive           : {plan['archive']}")
    print(f"manifest          : {plan['manifest_path']}")
    print(f"rows scanned      : {plan['rows_scanned']} (routed_to='{INBOX_LANE_KEY}', terminal)")
    print(f"tasks selected    : {plan['tasks_selected']}")
    print(f"  already migrated: {plan['tasks_already_written']} (manifest)")
    print(f"  new this run    : {plan['tasks_new']}")
    print(f"lines to add      : {plan['lines_to_add']} (one 'user' per task + one 'assistant' when an answer exists)")
    print(f"skipped           : {plan['skipped']}")


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Backfill Inbox-lane (routed_to='0_0') conversation turns "
                    "into ~/.pa/conversation-history.jsonl")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true",
                      help="print the plan, write nothing (default)")
    mode.add_argument("--apply", action="store_true",
                      help="append the planned lines + update the manifest")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    home = pa_home()
    plan = build_plan(home)
    print_plan(plan)

    if not args.apply:
        print("\ndry run — rerun with --apply to write. The ledger was only READ.")
        return

    if plan["lines_to_add"] == 0:
        print("\nnothing to write — every selected task is already migrated (0 lines added).")
        return

    archive = plan["archive"]
    os.makedirs(home, exist_ok=True)
    if not os.path.exists(archive):
        # Same convention as archiveNewTurns/ensure_queue_file: the target
        # exists before the lock dir can be taken; 'a' never truncates.
        with open(archive, "a", encoding="utf-8", newline="\n"):
            pass

    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with archive_lock(archive):
        # The identity dedup re-reads INSIDE the lock: a bot append between
        # the plan and here is part of the seen set, never raced.
        seen = tail_identities(archive)
        fresh = [ln for ln in plan["lines"] if turn_identity(ln) not in seen]
        if not fresh:
            print("\n0 lines added — the archive tail already holds every planned turn.")
            return
        backup = backup_archive(archive, home, today)
        with open(archive, "a", encoding="utf-8", newline="\n") as fh:
            for turn in fresh:
                fh.write(json.dumps(turn, ensure_ascii=False) + "\n")
        now_iso = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        manifest = plan["manifest"]
        manifest["last_apply"] = now_iso
        for task in plan["new_tasks"]:
            manifest["tasks"][task["task_id"]] = {"applied": now_iso}
        save_manifest(plan["manifest_path"], manifest)

    print(f"\nbackup            : {backup or '(none — archive did not exist)'}")
    print(f"lines added       : {len(fresh)}")
    print(f"tasks migrated    : {len(plan['new_tasks'])}")
    print("done — a second run is a no-op (manifest).")


if __name__ == "__main__":
    main()
