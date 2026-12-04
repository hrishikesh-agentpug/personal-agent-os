#!/usr/bin/env python3
"""Lane-person resolver for hidden topic-brain turns (profiles phase-3 item
(iv), D-A', 2026-11-14).

Deterministic, stdlib only — the execution-time carrier of person identity
for a PWA lane. The hidden `kind:'brain'` turn runs this at turn start (per
pa/docs/thread-brain-turn-contract.md); topic_brains.py imports
`resolve_lane_persons` for the INDEX.md Owner column — ONE resolver, two
consumers, never a second join.

Why a standalone script and not a topic_brains.py subcommand: the hidden
turn runs arbitrary CLIs under the contract doc — an argv tool is the only
shape every executor can invoke identically, and person resolution must
stay decoupled from brain-INDEX maintenance.

Resolution (exact):
  a. key must match ^0_\\d+$ — anything else is 'not-a-lane-key'.
  b. Read <pa_home>/voice-inbox/lane-threads/<key>.json (a dict of
     ThreadRecord); absent/unparseable/non-object -> 'no-lane-records'.
  c. Records newest-first by updatedAt (unparseable stamps sort last).
     Each record contributes its conversationId plus every id in
     voiceTaskIds; only ^vi-[0-9a-f]{12}$ ids qualify — poisoned ids are
     dropped BEFORE sqlite. Ids dedupe first-occurrence, capped at 20.
     Zero qualifying ids -> 'no-person-ids' (ledger never opened).
  d. Open <pa_home>/voice-inbox/ledger.sqlite READ-ONLY
     (file:<posix>?mode=ro, timeout=3 — same idiom as
     consolidation_turn_select.py's unseen_routed_threads). Absent,
     unopenable or missing tasks/conversation_meta/tenants -> ok:false
     'ledger-unreadable'.
  e. PRAGMA table_info(tenants) ONCE: a missing `role` column is the
     pre-v25 schema — every tenant row resolves role 'operator' (D-C(b):
     pre-v25 only the operator exists — never 'unknown'). The live ledger
     migrated to v25 on 2026-11-14 (user_version 25 — `role` +
     `google_email` present); the pre-v25 arm is retained for older
     ledgers and the pre-migration fixture. A missing `google_email`
     column drops the display-name middle chain.
  f. Joins: conversation_meta (conversation_id -> tenant_id), tasks
     (task_id -> tenant_id), tenants (tenant_id -> display_name[, role]
     [, google_email]). A resolved tenant_id with NO tenants row ->
     role 'unknown' (D-C(a) — member-class; a member whose row vanished
     never silently rides the operator class). A vi- id resolving to no
     tenant_id contributes nothing.
  g. display_name chain: non-empty display_name, else google_email local
     part (column present + non-empty), else the tenant_id string.
  h. persons = dedupe by tenant_id, first-seen order, cap 6 — extras
     counted in `extra` (no names dropped silently). records =
     newest-first per-record attribution for every lane record that
     resolved a tenant (first-resolving-id wins), cap 60.

stdout: exactly ONE `LANE_PERSONS_RESULT: {json}` line (same convention
as CONSOLIDATION_TURNS_RESULT in consolidation_turn_select.py); nothing
else on stdout — diagnostics go to stderr. Exit 0 on every resolved state
INCLUDING ok:false (fail-open data, not a crash); non-zero only on argv
errors.
"""

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

LANE_KEY_RE = re.compile(r"^0_\d+$")
VI_ID_RE = re.compile(r"^vi-[0-9a-f]{12}$")

LANE_THREADS_REL = ("voice-inbox", "lane-threads")
LEDGER_REL = ("voice-inbox", "ledger.sqlite")

MAX_IDS = 20        # total qualifying vi- ids fed to the ledger joins
MAX_PERSONS = 6     # persons shown; the remainder is counted in `extra`
MAX_RECORDS = 60    # per-record attributions, newest-first


def pa_home(explicit=None):
    home = explicit or os.environ.get("PA_HOME") or "~/.pa"
    return os.path.expanduser(home)


def home_path(home, name):
    return os.path.join(home, name)


def _result(ok, persons, extra, reason, records):
    return {"ok": ok, "persons": persons, "extra": extra,
            "reason": reason, "records": records}


def _empty(ok, reason):
    return _result(ok, [], 0, reason, [])


def _stamp_epoch(rec):
    """updatedAt -> epoch seconds, or None when missing/unparseable."""
    stamp = rec.get("updatedAt")
    if not isinstance(stamp, str) or not stamp.strip():
        return None
    try:
        return datetime.fromisoformat(
            stamp.strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _ordered_records(data):
    """Yield (record_id, record) newest-first; unparseable stamps last.

    Records with the same stamp keep file order (python sort stability —
    the newestLaneTurn tolerance the spec names).
    """
    parseable = []
    unparseable = []
    for item in data.items():
        epoch = _stamp_epoch(item[1]) if isinstance(item[1], dict) else None
        if epoch is None:
            unparseable.append(item)
        else:
            parseable.append((epoch, item))
    parseable.sort(key=lambda e: e[0], reverse=True)
    return [item for _epoch, item in parseable] + unparseable


def _record_ids(rec):
    """Qualifying vi- ids of ONE record, conversationId first then
    voiceTaskIds order; non-matching values are dropped here (before
    sqlite), malformed voiceTaskIds tolerated."""
    ids = []
    cid = rec.get("conversationId")
    if isinstance(cid, str) and VI_ID_RE.match(cid):
        ids.append(cid)
    vids = rec.get("voiceTaskIds")
    if isinstance(vids, list):
        for vid in vids:
            if isinstance(vid, str) and VI_ID_RE.match(vid):
                ids.append(vid)
    return ids


def _tenant_columns(conn):
    """tenant column presence: returns (has_role, has_google_email)."""
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(tenants)")}
    return "role" in cols, "google_email" in cols


def _person_for(row, tenant_id, has_role, has_email):
    """Resolve one tenants row to {tenant_id, display_name, role}."""
    if row is None:
        return {"tenant_id": tenant_id, "display_name": tenant_id,
                "role": "unknown"}
    if has_role:
        role = row["role"] if row["role"] else "unknown"
    else:
        role = "operator"  # D-C(b): pre-v25 schema — persons impossible
    display_name = row["display_name"]
    if not (isinstance(display_name, str) and display_name.strip()):
        email = row["google_email"] if has_email else None
        if isinstance(email, str) and email.strip():
            display_name = email.split("@", 1)[0]
        else:
            display_name = tenant_id
    return {"tenant_id": tenant_id, "display_name": display_name,
            "role": role}


def resolve_lane_persons(pa_home, key):
    """Resolve the persons a PWA lane's records belong to.

    Args:
        pa_home: PA_HOME path (explicit, never env here — callers resolve).
        key: the lane key (e.g. '0_9'); the hidden turn passes its workdir
             basename.

    Returns {"ok": bool, "persons": list, "extra": int,
             "reason": str|None, "records": list} — fail-open on every
    handled path (ok:false only when the ledger itself is unreadable).
    """
    # (a) lane-key guard
    if not isinstance(key, str) or not LANE_KEY_RE.match(key):
        return _empty(True, "not-a-lane-key")

    # (b) lane-record file
    lane_file = os.path.join(
        home_path(pa_home, os.path.join(*LANE_THREADS_REL)), key + ".json")
    try:
        with open(lane_file, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return _empty(True, "no-lane-records")
    if not isinstance(data, dict):
        return _empty(True, "no-lane-records")

    # (c) per-record ids, newest-first; flat dedupe cap at MAX_IDS
    ordered = [(rid, rec) for rid, rec in _ordered_records(data)
               if isinstance(rec, dict)]
    flat_ids = []
    seen_ids = set()
    record_id_lists = {}
    for record_id, rec in ordered:
        ids = _record_ids(rec)
        record_id_lists[record_id] = ids
        for vid in ids:
            if vid not in seen_ids:
                seen_ids.add(vid)
                flat_ids.append(vid)
    if not flat_ids:
        return _empty(True, "no-person-ids")
    capped_ids = flat_ids[:MAX_IDS]

    # (d) read-only ledger open — same idiom as consolidation_turn_select.
    ledger_path = os.path.join(pa_home, *LEDGER_REL)
    if not os.path.exists(ledger_path):
        return _empty(False, "ledger-unreadable")
    uri = "file:" + Path(ledger_path).as_posix() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=3)
    except sqlite3.Error:
        return _empty(False, "ledger-unreadable")
    try:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' "
            "AND name IN ('tasks','conversation_meta','tenants')").fetchone()
        if not row or row["n"] < 3:
            return _empty(False, "ledger-unreadable")

        # (e) column presence — one pragma, never per row.
        has_role, has_email = _tenant_columns(conn)

        # (f) joins. conversation_meta wins over tasks for the same id —
        # conversation provenance is the stronger attribution signal.
        placeholders = ",".join("?" for _ in capped_ids)
        tenant_by_id = {}
        for r in conn.execute(
                "SELECT task_id AS vid, tenant_id FROM tasks "
                "WHERE task_id IN (%s)" % placeholders, capped_ids):
            tenant_by_id[r["vid"]] = r["tenant_id"]
        for r in conn.execute(
                "SELECT conversation_id AS vid, tenant_id "
                "FROM conversation_meta WHERE conversation_id IN (%s)"
                % placeholders, capped_ids):
            tenant_by_id[r["vid"]] = r["tenant_id"]

        resolved_tids = {t for t in tenant_by_id.values() if t}
        tenant_rows = {}
        if resolved_tids:
            tid_list = sorted(resolved_tids)
            placeholders = ",".join("?" for _ in tid_list)
            for r in conn.execute(
                    "SELECT * FROM tenants WHERE tenant_id IN (%s)"
                    % placeholders, tid_list):
                tenant_rows[r["tenant_id"]] = r

        person_by_tid = {}
        for tid in resolved_tids:
            person_by_tid[tid] = _person_for(
                tenant_rows.get(tid), tid, has_role, has_email)
    except sqlite3.Error:
        return _empty(False, "ledger-unreadable")
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass

    # persons: dedupe by tenant_id over flat_ids order (first-seen wins).
    persons = []
    seen_tids = set()
    extra = 0
    for vid in flat_ids:
        tid = tenant_by_id.get(vid)
        if not tid or tid in seen_tids:
            continue
        seen_tids.add(tid)
        if len(persons) < MAX_PERSONS:
            persons.append(person_by_tid[tid])
        else:
            extra += 1

    # records: newest-first per-record attribution — the first resolving
    # id of the record wins; capped at MAX_RECORDS.
    records = []
    for record_id, rec in ordered:
        person = None
        for vid in record_id_lists.get(record_id, []):
            tid = tenant_by_id.get(vid)
            if tid:
                person = person_by_tid[tid]
                break
        if person is None:
            continue
        records.append({
            "record_id": record_id,
            "tenant_id": person["tenant_id"],
            "display_name": person["display_name"],
            "role": person["role"],
        })
        if len(records) >= MAX_RECORDS:
            break

    return _result(True, persons, extra, None, records)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--key", default=None,
                        help="lane key (default: basename of the working "
                             "directory — the hidden turn's workdir IS the "
                             "lane's topic home)")
    parser.add_argument("--pa-home", default=None,
                        help="override PA_HOME (tests)")
    # Keys like '-1000000000000_7822' start with '-': argparse would read
    # them as flags. Normalize "--key <dash-value>" to "--key=<value>"
    # (same fix topic_brains.py carries for --stamp/--rescan).
    args_list = list(argv if argv is not None else sys.argv[1:])
    if "--key" in args_list:
        i = args_list.index("--key")
        if i + 1 < len(args_list) and args_list[i + 1].startswith("-"):
            args_list[i] = "--key=" + args_list[i + 1]
            del args_list[i + 1]
    args = parser.parse_args(args_list)

    key = args.key or os.path.basename(os.getcwd())
    result = resolve_lane_persons(pa_home(args.pa_home), key)
    payload = {"key": key}
    payload.update(result)
    print("LANE_PERSONS_RESULT: " + json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
