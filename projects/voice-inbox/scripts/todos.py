#!/usr/bin/env python3
"""Assistant-side reader/writer for the voice-inbox operator's `todos` table.

Precedents:
  - task_input.py (direct non-task table access over the API server's SQLite WAL)
  - task_complete.py (operator-tenant resolution: PA_VOICE_INBOX_TENANT ->
    PA_OPERATOR_USER_ID -> single OPERATOR-role tenant row, never a member)

Subcommands exit 0 with one plain confirmation line on stdout, or exit 2 with
one plain error line on stderr. Never creates the ledger file or alters schema.
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import sqlite3
import sys
from datetime import datetime, timezone
from typing import NoReturn

# Byte-twins of src/todos.ts (pinned by tests/test_todos_script.py).
TODO_TEXT_MAX = 500
TODO_MAX = 200

TENANT_ID_RE = re.compile(r"^t-[A-Za-z0-9_.-]+$")


def fail(msg: str) -> NoReturn:
    print(msg, file=sys.stderr)
    sys.exit(2)


def pa_home() -> str:
    """PA_HOME from env or ~/.pa."""
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def ledger_path() -> str:
    return os.path.join(pa_home(), "voice-inbox", "ledger.sqlite")


def now_iso() -> str:
    """UTC ISO-8601 with milliseconds and Z suffix."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def mint_todo_id() -> str:
    return "td-" + secrets.token_hex(6)


def open_ledger() -> sqlite3.Connection:
    path = ledger_path()
    if not os.path.exists(path):
        fail("ledger missing: start the server first")
    conn = sqlite3.connect(path, timeout=3)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 3000")
    conn.execute("PRAGMA journal_mode = WAL")
    tables = {
        row["name"]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tenants', 'todos')"
        ).fetchall()
    }
    if not {"tenants", "todos"}.issubset(tables):
        conn.close()
        fail("ledger missing: start the server first")
    return conn


def resolve_operator_tenant(conn: sqlite3.Connection) -> str:
    """Resolve the operator tenant id; never resolves a member-role tenant."""
    if (os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip().lower() == "member":
        fail("member role cannot access operator todos")

    tenant_id = (os.environ.get("PA_VOICE_INBOX_TENANT") or "").strip()
    if not tenant_id:
        operator_id = (os.environ.get("PA_OPERATOR_USER_ID") or "").strip()
        if not operator_id:
            try:
                with open(os.path.join(pa_home(), "secrets.env"), encoding="utf-8") as fh:
                    for line in fh:
                        line = line.strip()
                        if not line or line.startswith("#") or "=" not in line:
                            continue
                        key, _, value = line.partition("=")
                        if key.strip() == "PA_OPERATOR_USER_ID":
                            operator_id = value.strip().strip("\"'")
                            break
            except OSError:
                pass
        if operator_id:
            tenant_id = f"t-{operator_id}"

    if not tenant_id:
        try:
            rows = conn.execute(
                "SELECT tenant_id FROM tenants WHERE role = 'operator'"
            ).fetchall()
        except sqlite3.OperationalError:
            rows = []
        if len(rows) == 1:
            tenant_id = rows[0]["tenant_id"]
        else:
            fail(
                "cannot resolve operator tenant: set PA_VOICE_INBOX_TENANT or "
                f"PA_OPERATOR_USER_ID (found {len(rows)} operator-role rows)"
            )

    if not TENANT_ID_RE.match(tenant_id):
        fail(f"resolved tenant id {tenant_id!r} is malformed")

    row = conn.execute(
        "SELECT role FROM tenants WHERE tenant_id = ?", (tenant_id,)
    ).fetchone()
    if row is None:
        fail(f"tenant {tenant_id} has no row in the tenants table")
    if (row["role"] or "").strip().lower() != "operator":
        fail(f"tenant {tenant_id} is not an operator-role tenant")
    return tenant_id


def _validate_text(raw: str) -> str:
    trimmed = raw.strip()
    if not trimmed:
        fail("text must not be empty")
    if len(trimmed) > TODO_TEXT_MAX:
        fail(f"text must be at most {TODO_TEXT_MAX} characters")
    return trimmed


def _resolve_target_id(conn: sqlite3.Connection, tenant_id: str, todo_id: str | None, text: str | None) -> str:
    if todo_id is not None:
        row = conn.execute(
            "SELECT id FROM todos WHERE tenant_id = ? AND id = ?",
            (tenant_id, todo_id),
        ).fetchone()
        if row is None:
            fail(f"todo not found: {todo_id}")
        return str(row["id"])
    assert text is not None
    row = conn.execute(
        "SELECT id FROM todos WHERE tenant_id = ? AND text = ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
        (tenant_id, text),
    ).fetchone()
    if row is None:
        fail("todo not found")
    return str(row["id"])


def cmd_add(conn: sqlite3.Connection, tenant_id: str, text: str) -> None:
    valid = _validate_text(text)
    todo_id = mint_todo_id()
    now = now_iso()
    with conn:
        conn.execute(
            "INSERT INTO todos (id, tenant_id, text, done, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)",
            (todo_id, tenant_id, valid, now, now),
        )
        conn.execute(
            "DELETE FROM todos WHERE tenant_id = ? AND id NOT IN ("
            "SELECT id FROM todos WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
            (tenant_id, tenant_id, TODO_MAX),
        )
    print(f"added {todo_id} {valid}")


def cmd_list(conn: sqlite3.Connection, tenant_id: str) -> None:
    rows = conn.execute(
        "SELECT id, text, done FROM todos WHERE tenant_id = ? ORDER BY created_at ASC, rowid ASC",
        (tenant_id,),
    ).fetchall()
    for row in rows:
        status = "done" if row["done"] else "todo"
        print(f"{row['id']}  [{status}]  {row['text']}")


def cmd_set_done(conn: sqlite3.Connection, tenant_id: str, done: bool, todo_id: str | None, text: str | None) -> None:
    tid = _resolve_target_id(conn, tenant_id, todo_id, text)
    now = now_iso()
    with conn:
        cur = conn.execute(
            "UPDATE todos SET done = ?, updated_at = ? WHERE tenant_id = ? AND id = ?",
            (1 if done else 0, now, tenant_id, tid),
        )
    if cur.rowcount == 0:
        fail(f"todo not found: {tid}")
    verb = "done" if done else "reopened"
    print(f"{verb} {tid}")


def cmd_delete(conn: sqlite3.Connection, tenant_id: str, todo_id: str | None, text: str | None) -> None:
    tid = _resolve_target_id(conn, tenant_id, todo_id, text)
    with conn:
        cur = conn.execute(
            "DELETE FROM todos WHERE tenant_id = ? AND id = ?",
            (tenant_id, tid),
        )
    if cur.rowcount == 0:
        fail(f"todo not found: {tid}")
    print(f"deleted {tid}")


def cmd_clear_done(conn: sqlite3.Connection, tenant_id: str) -> None:
    with conn:
        cur = conn.execute(
            "DELETE FROM todos WHERE tenant_id = ? AND done = 1",
            (tenant_id,),
        )
    print(f"removed {cur.rowcount}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Manage voice-inbox operator to-dos.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_add = sub.add_parser("add", help="Add a to-do item")
    p_add.add_argument("--text", required=True, help="To-do text (trimmed, 1..500 chars)")

    sub.add_parser("list", help="List operator to-dos (oldest first)")

    for name, help_text in (
        ("done", "Mark a to-do done"),
        ("reopen", "Reopen a completed to-do"),
        ("delete", "Delete a to-do"),
    ):
        p = sub.add_parser(name, help=help_text)
        grp = p.add_mutually_exclusive_group(required=True)
        grp.add_argument("--id", help="To-do id (td-...)")
        grp.add_argument("--text", help="Exact to-do text")

    sub.add_parser("clear-done", help="Delete all completed operator to-dos")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    conn = open_ledger()
    try:
        tenant_id = resolve_operator_tenant(conn)
        if args.cmd == "add":
            cmd_add(conn, tenant_id, args.text)
        elif args.cmd == "list":
            cmd_list(conn, tenant_id)
        elif args.cmd == "done":
            cmd_set_done(conn, tenant_id, True, args.id, args.text)
        elif args.cmd == "reopen":
            cmd_set_done(conn, tenant_id, False, args.id, args.text)
        elif args.cmd == "delete":
            cmd_delete(conn, tenant_id, args.id, args.text)
        elif args.cmd == "clear-done":
            cmd_clear_done(conn, tenant_id)
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
