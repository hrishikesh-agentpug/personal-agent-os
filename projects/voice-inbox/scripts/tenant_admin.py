#!/usr/bin/env python3
"""tenant_admin.py — account-isolation WP-14 operator tool for GHOST tenants.

A ghost is an operator-tenant row left unbound after SSO arm (b) was
narrowed (SPEC §3.12 item 1): once any operator identity is bound to a
Google account, the legacy SELECT never fires again and an unbound
operator row just sits there — inert for sign-in, but visible as a
second 'operator' in every surface that lists roles. This tool reports
such tenants and, for a provably-clean ghost, demotes it to 'member'
(with an auditable, reversible 'promote').

PUBLIC mechanism (SPEC §14): fictional tenant ids (t-100, t-200, t-300)
appear ONLY here and in tests — never a live tenant id.

Paths (all under PA_HOME, env, else ~/.pa — TESTS ALWAYS POINT PA_HOME
AT A TEMP HOME; this tool must never touch the live home from tests):

  <PA_HOME>/voice-inbox/ledger.sqlite          the ledger (schema v27; UNCHANGED by this tool)
  <PA_HOME>/voice-inbox/pairing-codes.json     the PENDING-code store (bare JSON array)
  <PA_HOME>/voice-inbox/push-subscriptions.json  web-push subscriptions (bare JSON array)
  <PA_HOME>/voice-inbox/tenant-admin-audit.jsonl  append-only audit trail

Why the pending-code read comes from the FILE, not the ledger's
pairing_codes table: the table records a code only AT CONSUMPTION, so it
can never show a live pending one — demote gating on the table would
green-light a ghost that still holds a live pairing code.

stdlib only. Exit codes: 0 success; 1 refusal/fault (reason on stderr).
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import NoReturn

TERMINAL_TASK_STATES = ("done", "failed", "cancelled")

# historical counts per ledger table. pairing_codes has no tenant_id — it
# scopes by the tenant's telegram_user_id (the pairing link).
TENANT_SCOPED_TABLES = (
    "tasks",
    "input_requests",
    "events",
    "sessions",
    "conversation_meta",
    "conversation_shares",
    "attachment_download_tokens",
    "task_client_requests",
    "followups",
    "followup_actions",
    "todos",
)


def pa_home() -> Path:
    return Path(os.environ.get("PA_HOME") or (Path.home() / ".pa"))


def vi_dir() -> Path:
    return pa_home() / "voice-inbox"


def ledger_path() -> Path:
    return vi_dir() / "ledger.sqlite"


def pairing_codes_path() -> Path:
    return vi_dir() / "pairing-codes.json"


def push_subscriptions_path() -> Path:
    return vi_dir() / "push-subscriptions.json"


def audit_path() -> Path:
    return vi_dir() / "tenant-admin-audit.jsonl"


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def iso_now() -> str:
    return now_utc().strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def parse_iso(value: str) -> datetime | None:
    """Parse an ISO-8601 Z timestamp; None when unparsable. Callers treat
    None as LIVE (fail closed) wherever a live count gates a write."""
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def refuse(reason: str) -> NoReturn:
    print(f"refusing: {reason}", file=sys.stderr)
    sys.exit(1)


def connect_ro() -> sqlite3.Connection:
    path = ledger_path()
    if not path.exists():
        refuse(f"ledger not found at {path} (set PA_HOME?)")
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except sqlite3.Error as exc:
        refuse(f"cannot open ledger read-only: {exc}")
    conn.row_factory = sqlite3.Row
    return conn


def connect_rw() -> sqlite3.Connection:
    path = ledger_path()
    if not path.exists():
        refuse(f"ledger not found at {path} (set PA_HOME?)")
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    return conn


# --- the two JSON stores --------------------------------------------------------


def read_pairing_store() -> tuple[list | None, str | None]:
    """(entries, error). Missing file ⇒ ([], None). Unreadable or unparsable
    ⇒ (None, reason) — the caller must treat that as 'unknown', never 0."""
    path = pairing_codes_path()
    if not path.exists():
        return [], None
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return None, f"unreadable: {exc}"
    try:
        data = json.loads(raw)
    except ValueError as exc:
        return None, f"unparsable JSON: {exc}"
    if not isinstance(data, list):
        return None, "not a JSON array"
    return data, None


def read_pending_pairing_count(entries: list, telegram_user_id: int, now: datetime) -> int:
    """Pending = an entry for THIS tenant's telegram_user_id whose
    expires_at is in the future. Unparsable expires_at counts live (fail
    closed)."""
    n = 0
    for entry in entries:
        if not isinstance(entry, dict):
            n += 1  # malformed entry: cannot prove it is not this tenant's
            continue
        if entry.get("telegram_user_id") != telegram_user_id:
            continue
        exp = parse_iso(entry.get("expires_at"))
        if exp is None or exp > now:
            n += 1
    return n


def read_push_subscription_count(tenant_id: str) -> int:
    """Rows in push-subscriptions.json with that tenantId. Missing or
    unparsable reads as 0 — the same fail-open the TS reader
    (web-push-store readSubscriptionsRaw) already applies."""
    path = push_subscriptions_path()
    if not path.exists():
        return 0
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 0
    if not isinstance(data, list):
        return 0
    return sum(
        1
        for entry in data
        if isinstance(entry, dict) and entry.get("tenantId") == tenant_id
    )


# --- report ---------------------------------------------------------------------


def live_session_count(conn: sqlite3.Connection, tenant_id: str, now: datetime) -> int:
    rows = conn.execute(
        "SELECT expires_at FROM sessions WHERE tenant_id = ?", (tenant_id,)
    ).fetchall()
    n = 0
    for (expires_at,) in rows:
        exp = parse_iso(expires_at)
        if exp is None or exp > now:
            n += 1
    return n


def historical_counts(conn: sqlite3.Connection, row: sqlite3.Row) -> dict:
    tables = {
        name
        for (name,) in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        ).fetchall()
    }
    counts: dict = {}
    for table in TENANT_SCOPED_TABLES:
        if table in tables:
            counts[table] = conn.execute(
                f"SELECT COUNT(*) FROM {table} WHERE tenant_id = ?", (row["tenant_id"],)
            ).fetchone()[0]
    if "pairing_codes" in tables:
        counts["pairing_codes"] = conn.execute(
            "SELECT COUNT(*) FROM pairing_codes WHERE telegram_user_id = ?",
            (row["telegram_user_id"],),
        ).fetchone()[0]
    return counts


def compute_live(conn: sqlite3.Connection, row: sqlite3.Row, now: datetime) -> tuple[dict, str | None]:
    """The ONE live-binding computation — report and the demote gate both
    read from it. (live dict, pairing_store_error); pairingCodes is None
    when the store is unreadable/unparsable."""
    entries, pairing_error = read_pairing_store()
    pending = (
        None
        if pairing_error is not None
        else read_pending_pairing_count(entries, row["telegram_user_id"], now)
    )
    live = {
        "sessions": live_session_count(conn, row["tenant_id"], now),
        "pairingCodes": pending,
        "openTasks": conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE tenant_id = ? AND state NOT IN (?, ?, ?)",
            (row["tenant_id"], *TERMINAL_TASK_STATES),
        ).fetchone()[0],
        "pendingAsks": conn.execute(
            "SELECT COUNT(*) FROM input_requests WHERE tenant_id = ? AND status = 'pending'",
            (row["tenant_id"],),
        ).fetchone()[0],
        "pushSubscriptions": read_push_subscription_count(row["tenant_id"]),
    }
    return live, pairing_error


def build_report(conn: sqlite3.Connection, row: sqlite3.Row, now: datetime) -> dict:
    live, _ = compute_live(conn, row, now)
    return {
        "tenant": row["tenant_id"],
        "role": row["role"],
        "googleBound": row["google_sub"] is not None,
        "live": live,
        "historical": historical_counts(conn, row),
    }


def cmd_report(args: argparse.Namespace) -> None:
    conn = connect_ro()
    try:
        now = now_utc()
        if args.tenant is not None:
            rows = conn.execute(
                "SELECT tenant_id, telegram_user_id, role, google_sub FROM tenants"
                " WHERE tenant_id = ?",
                (args.tenant,),
            ).fetchall()
            if not rows:
                refuse(f"unknown tenant {args.tenant}")
        else:
            rows = conn.execute(
                "SELECT tenant_id, telegram_user_id, role, google_sub FROM tenants"
                " ORDER BY created_at, tenant_id"
            ).fetchall()
        for row in rows:
            print(json.dumps(build_report(conn, row, now)))
    finally:
        conn.close()


# --- audit ----------------------------------------------------------------------


def append_audit(op: str, tenant: str, ref: str) -> None:
    path = audit_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    entry = {"ts": iso_now(), "op": op, "tenant": tenant, "ref": ref}
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")


def newest_audit_for(tenant: str) -> dict | None:
    path = audit_path()
    if not path.exists():
        return None
    newest: dict | None = None
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue  # a torn trailing line never blocks the audit scan
        if isinstance(entry, dict) and entry.get("tenant") == tenant:
            newest = entry
    return newest


# --- demote / promote -------------------------------------------------------------


def mint_ref() -> str:
    return "s-" + secrets.token_hex(6)


def load_tenant(conn: sqlite3.Connection, tenant_id: str) -> sqlite3.Row:
    row = conn.execute(
        "SELECT tenant_id, telegram_user_id, role, google_sub FROM tenants"
        " WHERE tenant_id = ?",
        (tenant_id,),
    ).fetchone()
    if row is None:
        refuse(f"unknown tenant {tenant_id}")
    return row


def gate_live_bindings(row: sqlite3.Row) -> None:
    """Every live count must be 0 — and a live count that cannot be
    computed refuses too. Reads ONLY through compute_live (the same path
    report prints), so the report can never disagree with the gate."""
    now = now_utc()
    conn = connect_ro()
    try:
        live, pairing_error = compute_live(conn, row, now)
    finally:
        conn.close()
    if pairing_error is not None:
        refuse(f"pairing-codes.json is {pairing_error} — cannot prove no pending pairing code")
    if live["pairingCodes"] > 0:
        refuse(f"{live['pairingCodes']} pending pairing code(s) — consume or let them expire first")
    if live["sessions"] > 0:
        refuse(f"{live['sessions']} live session(s)")
    if live["openTasks"] > 0:
        refuse(f"{live['openTasks']} open task(s)")
    if live["pendingAsks"] > 0:
        refuse(f"{live['pendingAsks']} pending ask(s)")
    if live["pushSubscriptions"] > 0:
        refuse(f"{live['pushSubscriptions']} push subscription(s)")


def cmd_demote(args: argparse.Namespace) -> None:
    if not args.yes:
        refuse("pass --yes to confirm the demote")
    tenant_id = args.tenant
    conn = connect_ro()
    try:
        row = load_tenant(conn, tenant_id)
        if row["role"] != "operator":
            refuse(f"role is {row['role']!r}, not 'operator' — demote is only for operator rows")
        if row["google_sub"] is not None:
            refuse(f"tenant is google-bound ({row['google_email']}) — its sign-in owns it")
        other = conn.execute(
            "SELECT COUNT(*) FROM tenants WHERE role = 'operator'"
            " AND google_sub IS NOT NULL AND tenant_id <> ?",
            (tenant_id,),
        ).fetchone()[0]
        if other == 0:
            refuse("no other google-bound operator tenant exists — this row is the only operator identity")
        gate_live_bindings(row)
    finally:
        conn.close()

    ref = mint_ref()
    conn = connect_rw()
    try:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute(
            "UPDATE tenants SET role = 'member'"
            " WHERE tenant_id = ? AND role = 'operator' AND google_sub IS NULL",
            (tenant_id,),
        )
        if cur.rowcount != 1:
            conn.rollback()
            refuse("tenant row changed concurrently — the guarded update matched 0 rows")
        conn.commit()
    except sqlite3.Error as exc:
        conn.rollback()
        refuse(f"ledger write failed: {exc}")
    finally:
        conn.close()
    append_audit("demote", tenant_id, ref)
    print(f"_Ref: {ref}_")


def cmd_promote(args: argparse.Namespace) -> None:
    if not args.yes:
        refuse("pass --yes to confirm the promote")
    tenant_id = args.tenant
    newest = newest_audit_for(tenant_id)
    if newest is None or newest.get("op") != "demote":
        refuse(
            f"newest audit row for {tenant_id} is "
            + (repr(newest.get("op")) if newest else "absent")
            + " — promote reverses only a demote by this tool"
        )
    conn = connect_ro()
    try:
        load_tenant(conn, tenant_id)
    finally:
        conn.close()
    ref = mint_ref()
    conn = connect_rw()
    try:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute(
            "UPDATE tenants SET role = 'operator'"
            " WHERE tenant_id = ? AND role = 'member' AND google_sub IS NULL",
            (tenant_id,),
        )
        if cur.rowcount != 1:
            conn.rollback()
            refuse("tenant row is not a demotable member (role changed, or google_sub present)")
        conn.commit()
    except sqlite3.Error as exc:
        conn.rollback()
        refuse(f"ledger write failed: {exc}")
    finally:
        conn.close()
    append_audit("promote", tenant_id, ref)
    print(f"_Ref: {ref}_")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="tenant_admin.py",
        description="Report/demote/promote ghost operator tenants (account isolation WP-14).",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_report = sub.add_parser("report", help="one JSON object per tenant")
    p_report.add_argument("--tenant", help="limit to one tenant id")
    p_report.set_defaults(fn=cmd_report)

    p_demote = sub.add_parser("demote", help="operator -> member for a clean unbound ghost")
    p_demote.add_argument("--tenant", required=True)
    p_demote.add_argument("--yes", action="store_true")
    p_demote.set_defaults(fn=cmd_demote)

    p_promote = sub.add_parser("promote", help="member -> operator, reversing this tool's demote")
    p_promote.add_argument("--tenant", required=True)
    p_promote.add_argument("--yes", action="store_true")
    p_promote.set_defaults(fn=cmd_promote)

    args = parser.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
