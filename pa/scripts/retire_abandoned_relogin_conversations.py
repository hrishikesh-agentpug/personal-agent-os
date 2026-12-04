#!/usr/bin/env python3
"""One-off cleanup (AI-386): retire abandoned relogin run-conversations.

Before 2026-10-16 the relogin driver minted every sign-in card into a
run-scoped conversation. Runs that died left those conversations open. This
script finds conversations where EVERY task is auth-shaped (a task.progress
event with payload step == 'auth', written by broker-api's mint path),
non-terminal, and untouched for more than 24 h, and retires each task through
the ONE sanctioned write path (task_complete.py --failed). No direct SQL
writes: the ledger is opened read-only.

Dry-run is the default; pass --apply to retire. Not a declared maintenance
job: it is a single in-wave cleanup, not recurring destructive work.
"""
import argparse
import json
import os
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TASK_COMPLETE = os.path.join(REPO_ROOT, "projects", "voice-inbox", "scripts", "task_complete.py")
REASON = "abandoned relogin run conversation (AI-386 cleanup)"
NON_TERMINAL = ("received", "transcribing", "routed", "running", "awaiting_input")
MIN_AGE = timedelta(hours=24)


def pa_home():
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def ledger_path():
    return os.path.join(pa_home(), "voice-inbox", "ledger.sqlite")


def open_readonly(path):
    if not os.path.exists(path):
        raise SystemExit("ledger missing: " + path)
    uri = "file:" + path.replace("\\", "/") + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=3)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 3000")
    return conn


def parse_ts(value):
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def is_auth_task(conn, task_id):
    for row in conn.execute(
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'",
        (task_id,),
    ):
        try:
            if json.loads(row["payload_json"]).get("step") == "auth":
                return True
        except (ValueError, AttributeError):
            continue
    return False


def find_abandoned(conn, now=None):
    """Return {conversation_id: [task_id, ...]} for fully abandoned conversations."""
    now = now or datetime.now(timezone.utc)
    convs = {}
    for row in conn.execute(
        "SELECT task_id, conversation_id, state, updated_at FROM tasks WHERE conversation_id != ''"
    ):
        convs.setdefault(row["conversation_id"], []).append(row)
    out = {}
    for cid, rows in convs.items():
        ok = True
        for r in rows:
            ts = parse_ts(r["updated_at"])
            if (
                r["state"] not in NON_TERMINAL
                or ts is None
                or now - ts < MIN_AGE
                or not is_auth_task(conn, r["task_id"])
            ):
                ok = False
                break
        if ok:
            out[cid] = [r["task_id"] for r in rows]
    return out


def retire(task_id):
    proc = subprocess.run(
        [sys.executable, TASK_COMPLETE, "--task", task_id, "--failed", "--reason", REASON, "--quiet"],
        capture_output=True, text=True, timeout=60, cwd=REPO_ROOT,
    )
    return proc.returncode == 0, (proc.stderr or proc.stdout).strip()[:200]


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--apply", action="store_true", help="retire (default is dry-run)")
    ap.add_argument("--dry-run", action="store_true", help="report only (default)")
    args = ap.parse_args(argv)
    apply = args.apply and not args.dry_run
    conn = open_readonly(ledger_path())
    try:
        found = find_abandoned(conn)
    finally:
        conn.close()
    print("mode: " + ("APPLY" if apply else "DRY-RUN"))
    print("%-28s %-34s %s" % ("conversation", "task ids", "action"))
    if not found:
        print("(no abandoned relogin conversations)")
    for cid, tasks in sorted(found.items()):
        for tid in tasks:
            if not apply:
                action = "would retire"
            else:
                ok, msg = retire(tid)
                action = "retired" if ok else "FAILED: " + msg
            print("%-28s %-34s %s" % (cid, tid, action))
    return 0


if __name__ == "__main__":
    sys.exit(main())
