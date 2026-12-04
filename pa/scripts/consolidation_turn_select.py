#!/usr/bin/env python3
"""
Turn selection for memory-consolidation Step 1 (idle-brain-consolidation briefs, 2026-11-06).

Deterministic companion to the memory-consolidation skill. No LLM involvement.
stdlib only. Deliberate LOCAL TWIN of the read-only ledger pattern in
projects/voice-inbox/scripts/migrate_inbox_turns_to_archive.py — pa scripts
must not import across into projects/voice-inbox/scripts.

Two operations:

  (default) SELECT — scan the live conversation archive and write every turn
      whose timestamp is strictly newer than the watermark to
      ~/.pa/consolidation-turns-pending.jsonl (full original JSON lines,
      archive order), minus this run's seen-guard exclusions, plus any
      previously held turns whose conversation has since been viewed.
      Excluded turns move to ~/.pa/consolidation-turns-held.jsonl (the raw
      line kept verbatim); a selection snapshot lands in
      ~/.pa/consolidation-turns-pending.meta.json for --commit. The
      watermark itself is NEVER written here.

  --commit  COMMIT — advance the watermark from the snapshot: to the newest
      examined timestamp, or to the selection moment when a first run found
      nothing. Run ONCE at the end of a completed consolidation run.

Watermark: ~/.pa/conversation-history.turn-watermark.json, shape
{"lastTurnTs": "<ISO-8601 UTC>"}; absent/unreadable = first run, and the
window is the trailing FIRST_RUN_WINDOW_HOURS hours. Timestamp-based, never
line-count-based: the archive rotates before appending, so a count watermark
would break on rotation (unlike Step 1B's never-rotated archive, which
counts lines). The boundary is EXCLUSIVE (turn_ts > watermark): the commit
writes the newest examined timestamp verbatim, so an inclusive boundary
would re-emit that turn on every following run.

Seen-guard (operator rule: only conversations whose latest answer has been
seen). A fresh turn is EXCLUDED when ALL hold:
  - rec["via"] == "route"        (voice-inbox origin; plain Telegram turns
                                  carry no via and proceed)
  - rec["thread_id"] is not None (thread-less routed turns cannot be mapped
                                  to a conversation and proceed)
  - str(thread_id) is in the unseen-threads set — the tails of routed_to
      keys of conversations whose conversation_meta.viewed_at is NULL or
      earlier than updated_at. Only keys whose chat part is a numeric id
      other than '0' count: '0_...' keys are PWA lanes whose turns never
      reach this archive and whose thread numbers collide with real
      Telegram threads; thread '0' itself is the general catch-all and is
      exempt (same spirit as the topic-merge pass).
The archive carries NO conversation identifier on any turn (verified
2026-11-06), so the mapping is thread-level. Ledger absent / unreadable /
schema-less = fallback OPEN on the fresh side (nothing excluded,
ledger_ok: false) and fail-HELD on the held side (promotions wait for a
readable ledger). Consolidation is never blocked by a guard error.

Output: exactly one machine-readable line
CONSOLIDATION_TURNS_RESULT: {json} (same convention as
TOPIC_CONSOLIDATION_RESULT in topic_consolidation.py). Exit 0 on every
handled path (fail-open guard conditions included); exit 2 for a commit
without a snapshot or a bad invocation; a traceback (exit 1) means a true
crash — the skill falls back to wholesale reading on a non-zero selector
exit and skips the commit.
"""

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Configured operator-local timezone — PA_TZ_OFFSET_MINUTES minutes east of
# UTC, default (and invalid-input fallback) 0 = UTC. Same convention as the
# TS ist.ts helpers and topic_brains.py. (Historically this constant was a
# hardcoded fixed-offset tzinfo; it was env-ized and renamed when the
# framework's built-in default became UTC.)
def _configured_tz() -> timezone:
    raw = os.environ.get("PA_TZ_OFFSET_MINUTES")
    if raw is None or raw == "":
        return timezone.utc
    try:
        return timezone(timedelta(minutes=int(raw)))
    except ValueError:
        return timezone.utc


LOCAL_TZ = _configured_tz()

ARCHIVE_NAME = "conversation-history.jsonl"
WATERMARK_NAME = "conversation-history.turn-watermark.json"
PENDING_NAME = "consolidation-turns-pending.jsonl"
HELD_NAME = "consolidation-turns-held.jsonl"
META_NAME = "consolidation-turns-pending.meta.json"
LEDGER_REL = ("voice-inbox", "ledger.sqlite")
FIRST_RUN_WINDOW_HOURS = 24

_CHAT_KEY_RE = re.compile(r"^-?\d+$")


def pa_home(explicit=None):
    home = explicit or os.environ.get("PA_HOME") or "~/.pa"
    return os.path.expanduser(home)


def home_path(home, name):
    return os.path.join(home, name)


def ledger_path_for(home):
    return os.path.join(home, *LEDGER_REL)


def parse_ts(value):
    """ISO-8601 string -> aware UTC datetime; None on anything unparseable."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso_z(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def read_watermark(path):
    """{"lastTurnTs": iso} -> datetime; None when absent/corrupt (first run)."""
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return parse_ts(data.get("lastTurnTs"))


def write_watermark(path, dt):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"lastTurnTs": iso_z(dt)}, fh)
        fh.write("\n")
    os.replace(tmp, path)


def unseen_routed_threads(ledger_path):
    """Thread tails of conversations whose latest answer is not yet seen.

    Returns (threads, ok): threads is a set of digit strings; ok is False
    when the ledger is absent, unreadable or schema-less (fail-open).
    Conversations absent from conversation_meta are treated as seen
    (fallback open per conversation).
    """
    if not os.path.exists(ledger_path):
        return set(), False
    uri = "file:" + Path(ledger_path).as_posix() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error:
        return set(), False
    try:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' "
            "AND name IN ('tasks','conversation_meta')").fetchone()
        if not row or row["n"] < 2:
            return set(), False
        unseen_by_conversation = {}
        for row in conn.execute(
                "SELECT conversation_id, viewed_at, updated_at FROM conversation_meta"):
            viewed = parse_ts(row["viewed_at"])
            updated = parse_ts(row["updated_at"])
            unseen_by_conversation[row["conversation_id"]] = (
                viewed is None or (updated is not None and viewed < updated))
        threads = set()
        for row in conn.execute(
                "SELECT DISTINCT conversation_id, routed_to FROM tasks "
                "WHERE routed_to IS NOT NULL AND routed_to != ''"):
            if not unseen_by_conversation.get(row["conversation_id"], False):
                continue
            parts = row["routed_to"].rsplit("_", 1)
            if len(parts) != 2:
                continue
            chat, tail = parts
            if not _CHAT_KEY_RE.match(chat) or chat == "0":
                continue  # '0_...' rows are PWA lanes — not this archive
            if not tail.isdigit() or tail == "0":
                continue  # thread 0 is the general catch-all — exempt
            threads.add(tail)
        return threads, True
    except sqlite3.Error:
        return set(), False
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass


def turn_is_guarded(rec, unseen_threads):
    """True when this turn belongs to a not-yet-seen voice-inbox conversation
    (thread-level mapping — see the module docstring for the exact rule)."""
    if rec.get("via") != "route":
        return False
    thread_id = rec.get("thread_id")
    if thread_id is None:
        return False
    return str(thread_id) in unseen_threads


def scan_archive(archive_path, cutoff):
    """(examined, skipped_unparseable, archive_missing); examined is a list of
    (dt, raw_line, rec) with dt >= cutoff, in archive order. raw_line keeps
    the turn byte-verbatim for the pending file."""
    examined = []
    skipped = 0
    if not os.path.exists(archive_path):
        return examined, skipped, True
    with open(archive_path, encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                skipped += 1
                continue
            if not isinstance(rec, dict):
                skipped += 1
                continue
            dt = parse_ts(rec.get("timestamp"))
            if dt is None:
                skipped += 1
                continue
            if dt <= cutoff:
                continue
            examined.append((dt, line, rec))
    return examined, skipped, False


def read_held(path):
    """Held-file entries; each is a dict with at least a str 'line'."""
    entries = []
    if not os.path.exists(path):
        return entries
    try:
        with open(path, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line:
                    continue
                try:
                    entries.append(json.loads(line))
                except ValueError:
                    continue
    except OSError:
        return []
    return [e for e in entries if isinstance(e, dict) and isinstance(e.get("line"), str)]


def write_held(path, entries):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        for entry in entries:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def _turn_key(thread_id, dt):
    return (str(thread_id), iso_z(dt))


def run_select(home, now=None):
    now = now or datetime.now(timezone.utc)
    watermark_path = home_path(home, WATERMARK_NAME)
    pending_path = home_path(home, PENDING_NAME)
    held_path = home_path(home, HELD_NAME)
    meta_path = home_path(home, META_NAME)
    archive_path = home_path(home, ARCHIVE_NAME)

    watermark = read_watermark(watermark_path)
    first_run = watermark is None
    cutoff = watermark if not first_run else now - timedelta(hours=FIRST_RUN_WINDOW_HOURS)

    examined, skipped, archive_missing = scan_archive(archive_path, cutoff)
    unseen_threads, ledger_ok = unseen_routed_threads(ledger_path_for(home))
    held_before = read_held(held_path)

    # Held rotations first: promote entries whose thread is no longer unseen.
    # On a failed ledger read, keep everything held (fail-HELD — an unknown
    # seen-state never silently releases a held turn).
    promoted = []
    promoted_keys = set()
    still_held = []
    for entry in held_before:
        key = (str(entry.get("thread")), str(entry.get("ts")))
        if ledger_ok and str(entry.get("thread")) not in unseen_threads:
            promoted.append(entry["line"])
            promoted_keys.add(key)
        else:
            still_held.append(entry)

    included = []
    newly_excluded = []
    for dt, line, rec in examined:
        if _turn_key(rec.get("thread_id"), dt) in promoted_keys:
            continue  # already riding the promoted copy — never write twice
        if ledger_ok and turn_is_guarded(rec, unseen_threads):
            newly_excluded.append((dt, line, rec))
        else:
            included.append((dt, line, rec))

    held_keys = {(str(e.get("thread")), str(e.get("ts"))) for e in held_before}
    for dt, line, rec in newly_excluded:
        key = _turn_key(rec.get("thread_id"), dt)
        if key in held_keys:
            continue  # already parked by an earlier run
        held_keys.add(key)
        still_held.append({
            "held_since": iso_z(now),
            "thread": str(rec.get("thread_id")),
            "ts": iso_z(dt),
            "line": line,
        })
    write_held(held_path, still_held)

    with open(pending_path, "w", encoding="utf-8") as fh:
        for line in promoted:
            fh.write(line + "\n")
        for _dt, line, _rec in included:
            fh.write(line + "\n")

    max_examined = max((dt for dt, _line, _rec in examined), default=None)
    # Result-line keys are snake_case (same convention as TOPIC_CONSOLIDATION_RESULT).
    meta = {
        "generated_at": iso_z(now),
        "first_run": first_run,
        "max_examined_ts": iso_z(max_examined) if max_examined else None,
        "examined": len(examined),
        "included": len(included),
        "excluded_unseen": len(newly_excluded),
        "promoted": len(promoted),
        "skipped_unparseable": skipped,
        "ledger_ok": ledger_ok,
        "archive_missing": archive_missing,
        "held_total": len(still_held),
    }
    tmp = meta_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(meta, fh)
        fh.write("\n")
    os.replace(tmp, meta_path)

    result = dict(meta)
    result.update({
        "ok": True,
        "mode": "select",
        "watermark_before": iso_z(watermark) if watermark else None,
        "pending_path": pending_path,
        # camelCase aliases of the two guard-state counts (the selector
        # contract WP-1's tests pin); snake_case above stays canonical.
        "excludedUnseen": meta["excluded_unseen"],
        "ledgerOk": meta["ledger_ok"],
    })
    return result


def run_commit(home, now=None):
    now = now or datetime.now(timezone.utc)
    meta_path = home_path(home, META_NAME)
    watermark_path = home_path(home, WATERMARK_NAME)
    try:
        with open(meta_path, encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, ValueError):
        meta = None
    if not isinstance(meta, dict):
        return {"ok": False, "mode": "commit", "committed": False,
                "error": "no selection snapshot — run the selector first"}
    previous = read_watermark(watermark_path)
    max_examined = parse_ts(meta.get("max_examined_ts"))
    if max_examined is not None:
        new_wm = max_examined
    elif meta.get("first_run"):
        new_wm = parse_ts(meta.get("generated_at")) or now
    else:
        new_wm = previous  # nothing examined on a later run — unchanged
    committed = new_wm is not None and new_wm != previous
    if new_wm is not None:
        write_watermark(watermark_path, new_wm)
    return {
        "ok": True,
        "mode": "commit",
        "committed": committed,
        "watermark_before": iso_z(previous) if previous else None,
        "watermark_after": iso_z(new_wm) if new_wm else None,
        "held_total": meta.get("held_total"),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--commit", action="store_true",
                        help="advance the watermark from the last selection snapshot")
    parser.add_argument("--pa-home", default=None, help="override PA_HOME (tests)")
    args = parser.parse_args(argv)
    home = pa_home(args.pa_home)
    if args.commit:
        result = run_commit(home)
    else:
        result = run_select(home)
    print("CONSOLIDATION_TURNS_RESULT: " + json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 2


if __name__ == "__main__":
    sys.exit(main())
