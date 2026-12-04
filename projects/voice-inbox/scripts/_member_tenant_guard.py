"""Member-tenant check shared by the voice-inbox worker task scripts.

Account-isolation C32/H24 (2026-11-23): a member worker may run the task
scripts, but every script that addresses a task by id must refuse a task of
another tenant. ONE source of truth for that check lives here; the scripts
(task_request, task_complete, task_telemetry, task_input, task_blocker_ask,
check_routed_work) call it right after argument parsing.

Binding rule: it applies ONLY when env PA_WORKER_TENANT_ROLE == "member".
Any other value (unset, "operator") is a no-op, so operator behaviour is
byte-identical. Under member role, a missing PA_VOICE_INBOX_TENANT is refused.
A refusal is one plain stderr line (REFUSAL_TEXT) and exit 2, before any read
or write. Fail-closed for members: a missing/unreadable ledger or an unknown
task id refuses exactly like a foreign one (no existence oracle). Env
spoofing inside the member's own shell is the read-guard hook's job.
"""

from __future__ import annotations

import os
import sqlite3
import sys
from typing import NoReturn


def is_member() -> bool:
    return (os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip() == "member"


# The ONE line a refused member worker sees: plain, addressed to the worker,
# and silent about ids, paths, variable names and the mechanism (member-day
# wording rule, 2026-11-23). The reason stays out of the output on purpose.
REFUSAL_TEXT = "That isn't available from this account."


def refuse(reason: str = "") -> NoReturn:
    """Exit 2 with the plain refusal line; `reason` is for readers of the code."""
    print(REFUSAL_TEXT, file=sys.stderr)
    raise SystemExit(2)


def member_tenant() -> str | None:
    """None for a non-member caller; the member's own tenant id otherwise
    (refuses when PA_VOICE_INBOX_TENANT is missing)."""
    if not is_member():
        return None
    own = (os.environ.get("PA_VOICE_INBOX_TENANT") or "").strip()
    if not own:
        refuse("PA_VOICE_INBOX_TENANT is not set for a member worker")
    return own


def _ledger_path() -> str:
    home = os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")
    return os.path.join(home, "voice-inbox", "ledger.sqlite")


def guard_task(task_id: str | None, conn: sqlite3.Connection | None = None) -> None:
    """Refuse when a member addresses any task that is not her own tenant's.

    Fail-closed for members: a missing or unreadable ledger, a task id that
    does not exist and a task of another tenant all refuse with the same one
    line, so the answer never tells a member whether someone else's id exists
    and never surfaces the script's own not-found text (ids, paths)."""
    own = member_tenant()
    if own is None or not task_id:
        return
    close = False
    row = None
    try:
        if conn is None:
            path = _ledger_path()
            if not os.path.exists(path):
                refuse("the ledger is missing, so the task's tenant cannot be verified")
            # mode=rw, never mode=ro (WP-5, ORCHESTRATOR-RULINGS 2026-11-26
            # 04:35 Blocker A): SQLite refuses a read-only open of a WAL
            # database once the -wal/-shm sidecars are gone (read-only cannot
            # create the shared-index file), so the system python 3.9.6 could
            # not open the ledger at all and every member stamp refused.
            # rw still never creates a missing file (the exists check above
            # stands) and the guard only ever SELECTs. NOT immutable=1
            # (stale reads under concurrent writers). Pinned by
            # src/tests/member-guard-ledger-open.test.ts.
            conn = sqlite3.connect(f"file:{path}?mode=rw", uri=True, timeout=3)
            close = True
        row = conn.execute(
            "SELECT 1 FROM tasks WHERE task_id = ? AND tenant_id = ?",
            (task_id, own)).fetchone()
    except sqlite3.Error:
        refuse("the ledger could not be read to verify the task's tenant")
    finally:
        if close and conn is not None:
            conn.close()
    if row is None:
        refuse(f"task {task_id} is not one of this member's tasks")


def guard_tasks(task_ids) -> None:
    """guard_task over every id of a repeatable flag (None/empty is a no-op)."""
    for task_id in task_ids or ():
        guard_task(task_id)


def guard_own_tenant(tenant_id: str, conn: sqlite3.Connection) -> None:
    """Member-only: the member's own tenant must have a tenants row; a missing
    row or an unreadable table refuses with the plain line (never the
    caller's own error text, which names the id and the variables)."""
    if not is_member():
        return
    try:
        exists = conn.execute(
            "SELECT 1 FROM tenants WHERE tenant_id = ?", (tenant_id,)).fetchone()
    except sqlite3.Error:
        refuse("the ledger could not be read to verify the member's tenant")
    if exists is None:
        refuse("the member's tenant has no tenants row")
