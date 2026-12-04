#!/usr/bin/env python3
"""Account-isolation WP-14: scripts/tenant_admin.py (report / demote /
promote) against a REAL ledger — the schema is created by the package's own
dist/ledger.js openLedger through node, never re-declared here, so the tests
run against exactly the production schema.

Every test drives a TEMP home: PA_HOME points at a per-test tmpdir and the
tool never sees the live ~/.pa. The script under test is located through
TENANT_ADMIN_SCRIPT (default scripts/tenant_admin.py) so the §9 sabotage
mutants can be run from a scratch copy without touching the repo.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

VI_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = Path(os.environ.get("TENANT_ADMIN_SCRIPT") or VI_ROOT / "scripts" / "tenant_admin.py")
DIST_LEDGER = VI_ROOT / "dist" / "ledger.js"
NODE = os.environ.get("NODE_BIN") or shutil.which("node")

# Clock-robust fixture anchors (w1 verify fix): derived from the real clock at
# import so the "definitely expired / definitely live" semantics hold on any
# day, at any hour — the same-day literals below were only valid before
# 2026-11-25T18:00Z and went permanently red at that instant.
_NOW = datetime.now(timezone.utc)
NOW_ISO = _NOW.strftime("%Y-%m-%dT%H:%M:%S.000Z")
PAST_ISO = (_NOW - timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
FUTURE_ISO = (_NOW + timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


# --- fixtures -----------------------------------------------------------------


def _node_init_ledger(ledger: Path) -> None:
    """Create the real production schema by opening a ledger through the
    package's own compiled ledger.js (the same openLedger the server runs)."""
    if NODE is None:
        pytest.fail("node not on PATH — export PATH with node 22 first")
    if not DIST_LEDGER.exists():
        pytest.fail(f"{DIST_LEDGER} missing — run `npm run build` in projects/voice-inbox first")
    snippet = (
        "import { pathToFileURL } from 'node:url';\n"
        "const mod = await import(pathToFileURL(process.env.VI_DIST_LEDGER).href);\n"
        "const db = mod.openLedger(process.env.VI_LEDGER_PATH);\n"
        "db.close();\n"
    )
    env = dict(os.environ, VI_DIST_LEDGER=str(DIST_LEDGER), VI_LEDGER_PATH=str(ledger))
    proc = subprocess.run(
        [NODE, "--input-type=module", "-e", snippet],
        env=env, capture_output=True, text=True, timeout=120,
    )
    assert proc.returncode == 0, f"ledger init failed: {proc.stderr}"


@pytest.fixture()
def home(tmp_path):
    """A temp PA_HOME with a voice-inbox dir holding a real-schema ledger."""
    h = tmp_path / "home"
    vidir = h / "voice-inbox"
    vidir.mkdir(parents=True)
    _node_init_ledger(vidir / "ledger.sqlite")
    return h


def run_tool(home: Path, *args: str) -> subprocess.CompletedProcess:
    env = dict(os.environ, PA_HOME=str(home))
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        env=env, capture_output=True, text=True, timeout=120,
    )


def db(home: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(home / "voice-inbox" / "ledger.sqlite")
    conn.row_factory = sqlite3.Row
    return conn


def seed_tenant(home, tenant_id, tg_uid, *, role="operator", google_sub=None,
                created_at=NOW_ISO, display=None):
    conn = db(home)
    conn.execute(
        "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name,"
        " created_at, google_sub, google_email, role) VALUES (?,?,?,?,?,?,?,?)",
        (tenant_id, tg_uid, 0, display or f"Tenant {tenant_id}", created_at,
         google_sub, f"{google_sub}@example.com" if google_sub else None, role),
    )
    conn.commit()
    conn.close()


def seed_session(home, tenant_id, token_hash, *, expires_at):
    conn = db(home)
    conn.execute(
        "INSERT INTO sessions (token_hash, tenant_id, created_at, expires_at, last_seen_at)"
        " VALUES (?,?,?,?,?)",
        (token_hash, tenant_id, PAST_ISO, expires_at, PAST_ISO),
    )
    conn.commit()
    conn.close()


def seed_task(home, tenant_id, task_id, *, state):
    conn = db(home)
    conn.execute(
        "INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at,"
        " updated_at, conversation_id) VALUES (?,?,?,?,?,?,?,?)",
        (task_id, tenant_id, "text", f"request {task_id}", state, PAST_ISO, PAST_ISO, task_id),
    )
    conn.commit()
    conn.close()


def seed_ask(home, tenant_id, task_id, request_id, *, status):
    conn = db(home)
    conn.execute(
        "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, status,"
        " created_at) VALUES (?,?,?,?,?,?,?)",
        (request_id, task_id, tenant_id, "text", f"prompt {request_id}", status, PAST_ISO),
    )
    conn.commit()
    conn.close()


def seed_consumed_code(home, tg_uid, code_hash):
    conn = db(home)
    conn.execute(
        "INSERT INTO pairing_codes (code_hash, telegram_user_id, telegram_chat_id, created_at,"
        " expires_at, consumed_at) VALUES (?,?,?,?,?,?)",
        (code_hash, tg_uid, 0, PAST_ISO, PAST_ISO, PAST_ISO),
    )
    conn.commit()
    conn.close()


def seed_event(home, tenant_id, task_id, ref_id):
    conn = db(home)
    conn.execute(
        "INSERT INTO events (tenant_id, task_id, ref_id, kind, payload_json, ts)"
        " VALUES (?,?,?,?,?,?)",
        (tenant_id, task_id, ref_id, "task.received", "{}", PAST_ISO),
    )
    conn.commit()
    conn.close()


def write_pairing_file(home, entries):
    path = home / "voice-inbox" / "pairing-codes.json"
    path.write_text(json.dumps(entries), encoding="utf-8")
    return path


def pairing_entry(tg_uid, *, code="ABCD2345", expires_at=FUTURE_ISO):
    return {
        "code": code,
        "telegram_user_id": tg_uid,
        "telegram_chat_id": -100000 - tg_uid,
        "first_name": None,
        "created_at": PAST_ISO,
        "expires_at": expires_at,
    }


def push_entry(tenant_id, endpoint):
    return {
        "endpoint": endpoint,
        "keys": {"p256dh": "k1", "auth": "k2"},
        "tenantId": tenant_id,
        "createdAt": PAST_ISO,
    }


def write_push_file(home, entries):
    path = home / "voice-inbox" / "push-subscriptions.json"
    path.write_text(json.dumps(entries), encoding="utf-8")
    return path


def report_lines(home, *args):
    proc = run_tool(home, "report", *args)
    assert proc.returncode == 0, f"report failed: rc={proc.returncode} stderr={proc.stderr}"
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def report_one(home, tenant_id):
    rows = report_lines(home, "--tenant", tenant_id)
    assert len(rows) == 1, f"expected exactly one report row for {tenant_id}, got {rows}"
    assert rows[0]["tenant"] == tenant_id
    return rows[0]


# --- report: live vs historical ------------------------------------------------


def test_report_live_vs_historical_counts(home):
    # t-100: the ghost (operator, unbound). t-200: the google-bound operator.
    seed_tenant(home, "t-100", 100, created_at="2026-10-01T00:00:00.000Z")
    seed_tenant(home, "t-200", 200, google_sub="g-200", created_at="2026-10-02T00:00:00.000Z")
    # Ghost: an EXPIRED session (historical only), an open task, a pending ask.
    seed_session(home, "t-100", "a" * 64, expires_at=PAST_ISO)
    seed_task(home, "t-100", "vi-open100", state="running")
    seed_task(home, "t-100", "vi-done100", state="done")
    seed_ask(home, "t-100", "vi-open100", "ir-1", status="pending")
    seed_ask(home, "t-100", "vi-done100", "ir-2", status="answered")
    # Bound operator: a LIVE session, terminal tasks only.
    seed_session(home, "t-200", "b" * 64, expires_at=FUTURE_ISO)
    seed_task(home, "t-200", "vi-done200", state="done")
    # Pending store: one UNEXPIRED + one EXPIRED entry for the ghost's tg id,
    # one unrelated pending entry; the ledger pairing_codes row is CONSUMED.
    write_pairing_file(home, [
        pairing_entry(100, code="AAAA2222", expires_at=FUTURE_ISO),
        pairing_entry(100, code="BBBB3333", expires_at=PAST_ISO),
        pairing_entry(999, code="CCCC4444", expires_at=FUTURE_ISO),
    ])
    seed_consumed_code(home, 100, "c" * 64)
    write_push_file(home, [push_entry("t-100", "https://ep/1"), push_entry("t-200", "https://ep/2")])

    ghost = report_one(home, "t-100")
    assert ghost["role"] == "operator"
    assert ghost["googleBound"] is False
    assert ghost["live"] == {
        "sessions": 0,          # expired session is NOT live
        "pairingCodes": 1,      # only the unexpired entry for tg 100
        "openTasks": 1,         # 'running'; 'done' is terminal
        "pendingAsks": 1,       # 'pending'; 'answered' is not
        "pushSubscriptions": 1,
    }
    hist = ghost["historical"]
    assert hist["sessions"] == 1, "the expired session is historical"
    assert hist["tasks"] == 2
    assert hist["input_requests"] == 2
    assert hist["pairing_codes"] == 1, "a consumed pairing_codes row is historical only"
    assert hist["events"] == 0

    bound = report_one(home, "t-200")
    assert bound["role"] == "operator"
    assert bound["googleBound"] is True
    assert bound["live"]["sessions"] == 1
    assert bound["live"]["pairingCodes"] == 0, "another tenant's pending code is not this tenant's"
    assert bound["live"]["openTasks"] == 0


def test_report_without_tenant_lists_every_tenant(home):
    seed_tenant(home, "t-100", 100, created_at="2026-10-01T00:00:00.000Z")
    seed_tenant(home, "t-200", 200, google_sub="g-200", created_at="2026-10-02T00:00:00.000Z")
    rows = report_lines(home)
    assert [r["tenant"] for r in rows] == ["t-100", "t-200"]
    assert rows[0]["googleBound"] is False and rows[1]["googleBound"] is True


def test_report_absent_stores_read_as_zero(home):
    seed_tenant(home, "t-100", 100)
    row = report_one(home, "t-100")
    assert row["live"]["pairingCodes"] == 0, "a missing pairing-codes.json reads as 0"
    assert row["live"]["pushSubscriptions"] == 0, "a missing push-subscriptions.json reads as 0"


def test_report_unparsable_pairing_file_is_null(home):
    seed_tenant(home, "t-100", 100)
    (home / "voice-inbox" / "pairing-codes.json").write_text("{not json", encoding="utf-8")
    row = report_one(home, "t-100")
    assert row["live"]["pairingCodes"] is None


def test_report_unknown_tenant_fails(home):
    seed_tenant(home, "t-100", 100)
    proc = run_tool(home, "report", "--tenant", "t-404")
    assert proc.returncode != 0
    assert "t-404" in proc.stderr


# --- demote refusals ------------------------------------------------------------


def test_demote_refuses_pending_pairing_code(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    write_pairing_file(home, [pairing_entry(100)])
    proc = run_tool(home, "demote", "--tenant", "t-100", "--yes")
    assert proc.returncode != 0
    assert "pending pairing" in proc.stderr
    assert stderr_refuses(proc)
    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "operator"
    assert audit_rows(home) == [], "a refusal must never append an audit row"


def test_demote_refuses_unparsable_pairing_file(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    (home / "voice-inbox" / "pairing-codes.json").write_text("{oops", encoding="utf-8")
    proc = run_tool(home, "demote", "--tenant", "t-100", "--yes")
    assert proc.returncode != 0
    assert "unparsable" in proc.stderr or "unreadable" in proc.stderr
    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "operator"


def test_demote_refuses_google_bound_row(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    proc = run_tool(home, "demote", "--tenant", "t-200", "--yes")
    assert proc.returncode != 0
    assert "google-bound" in proc.stderr


def test_demote_refuses_when_no_other_bound_operator(home):
    # The ghost is the ONLY operator row — demoting it would orphan the install.
    seed_tenant(home, "t-100", 100)
    proc = run_tool(home, "demote", "--tenant", "t-100", "--yes")
    assert proc.returncode != 0
    assert "bound operator" in proc.stderr
    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "operator"


def test_demote_refuses_member_row(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    seed_tenant(home, "t-300", 300, role="member", google_sub="g-300")
    proc = run_tool(home, "demote", "--tenant", "t-300", "--yes")
    assert proc.returncode != 0
    assert "operator" in proc.stderr


@pytest.mark.parametrize("live_kind", ["session", "open_task", "pending_ask", "push"])
def test_demote_refuses_any_live_binding(home, live_kind):
    """M-WP14a target: the any-live-binding refusal. A clean ghost except ONE
    live binding must refuse, whatever the binding class."""
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    if live_kind == "session":
        seed_session(home, "t-100", "d" * 64, expires_at=FUTURE_ISO)
    elif live_kind == "open_task":
        seed_task(home, "t-100", "vi-live", state="running")
    elif live_kind == "pending_ask":
        seed_task(home, "t-100", "vi-live", state="done")
        seed_ask(home, "t-100", "vi-live", "ir-live", status="pending")
    elif live_kind == "push":
        write_push_file(home, [push_entry("t-100", "https://ep/live")])
    proc = run_tool(home, "demote", "--tenant", "t-100", "--yes")
    assert proc.returncode != 0, f"demote succeeded despite a live {live_kind}: {proc.stdout}"
    assert stderr_refuses(proc)
    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "operator"
    assert audit_rows(home) == []


def test_demote_refuses_without_yes(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    proc = run_tool(home, "demote", "--tenant", "t-100")
    assert proc.returncode != 0
    assert "--yes" in proc.stderr


def stderr_refuses(proc):
    assert proc.stderr.startswith("refusing"), f"expected a refusing stderr, got: {proc.stderr!r}"
    return True


# --- demote success + promote ---------------------------------------------------


def audit_rows(home):
    path = home / "voice-inbox" / "tenant-admin-audit.jsonl"
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def test_demote_clean_ghost_succeeds_and_audits(home):
    seed_tenant(home, "t-100", 100, created_at="2026-10-01T00:00:00.000Z")
    seed_tenant(home, "t-200", 200, google_sub="g-200", created_at="2026-10-02T00:00:00.000Z")
    # Historical-only debris: expired session, terminal task, consumed code.
    seed_session(home, "t-100", "e" * 64, expires_at=PAST_ISO)
    seed_task(home, "t-100", "vi-old", state="failed")
    seed_consumed_code(home, 100, "f" * 64)

    proc = run_tool(home, "demote", "--tenant", "t-100", "--yes")
    assert proc.returncode == 0, f"clean-ghost demote failed: {proc.stderr}"
    ref_line = next((ln for ln in proc.stdout.splitlines() if ln.startswith("_Ref:")), "")
    assert ref_line, f"no _Ref: line printed: {proc.stdout!r}"
    assert ref_line.startswith("_Ref: s-") and ref_line.endswith("_")
    ref = ref_line[len("_Ref: "):-1]
    assert len(ref) == len("s-") + 12, f"ref {ref!r} is not s-<12 hex>"
    int(ref[2:], 16)  # 12 hex chars

    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "member"
        bound = conn.execute("SELECT role, google_sub FROM tenants WHERE tenant_id='t-200'").fetchone()
        assert bound[0] == "operator" and bound[1] == "g-200", "the bound operator must be untouched"

    rows = audit_rows(home)
    assert len(rows) == 1
    assert rows[0]["op"] == "demote"
    assert rows[0]["tenant"] == "t-100"
    assert rows[0]["ref"] == ref
    assert rows[0]["ts"]  # timestamped


def test_promote_reverses_a_tool_demoted_row(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    assert run_tool(home, "demote", "--tenant", "t-100", "--yes").returncode == 0

    proc = run_tool(home, "promote", "--tenant", "t-100", "--yes")
    assert proc.returncode == 0, f"promote failed: {proc.stderr}"
    assert "_Ref: s-" in proc.stdout
    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "operator"
    rows = audit_rows(home)
    assert [r["op"] for r in rows] == ["demote", "promote"]
    assert rows[1]["tenant"] == "t-100"
    assert rows[1]["ref"] != rows[0]["ref"], "promote mints its own ref"


def test_promote_refuses_a_row_the_tool_never_demoted(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    seed_tenant(home, "t-300", 300, role="member", google_sub="g-300")
    for tid in ("t-100", "t-200", "t-300"):
        proc = run_tool(home, "promote", "--tenant", tid, "--yes")
        assert proc.returncode != 0, f"promote succeeded for never-demoted {tid}"
        assert stderr_refuses(proc)
    with db(home) as conn:
        roles = dict(conn.execute("SELECT tenant_id, role FROM tenants").fetchall())
    assert roles == {"t-100": "operator", "t-200": "operator", "t-300": "member"}
    assert audit_rows(home) == []


def test_promote_refuses_when_newest_audit_row_is_not_a_demote(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    assert run_tool(home, "demote", "--tenant", "t-100", "--yes").returncode == 0
    assert run_tool(home, "promote", "--tenant", "t-100", "--yes").returncode == 0
    # Newest audit row for t-100 is now 'promote' — a second promote refuses.
    proc = run_tool(home, "promote", "--tenant", "t-100", "--yes")
    assert proc.returncode != 0
    assert stderr_refuses(proc)
    with db(home) as conn:
        assert conn.execute("SELECT role FROM tenants WHERE tenant_id='t-100'").fetchone()[0] == "operator"


def test_demote_then_promote_round_trip_keeps_google_sub_null(home):
    seed_tenant(home, "t-100", 100)
    seed_tenant(home, "t-200", 200, google_sub="g-200")
    for cmd in ("demote", "promote"):
        assert run_tool(home, cmd, "--tenant", "t-100", "--yes").returncode == 0
    with db(home) as conn:
        row = conn.execute(
            "SELECT role, google_sub, google_email FROM tenants WHERE tenant_id='t-100'"
        ).fetchone()
    assert row[0] == "operator" and row[1] is None and row[2] is None
