#!/usr/bin/env python3
"""Emit telemetry events for a voice-inbox task (the worker-side checkpoint feed).

Invoked BY the worker that owns the task, per the route injection text:

    python "<repo>/projects/voice-inbox/scripts/task_telemetry.py" start --task vi-x
    python "<repo>/projects/voice-inbox/scripts/task_telemetry.py" progress --task vi-x --step "..."
    python "<repo>/projects/voice-inbox/scripts/task_telemetry.py" --event task.failed \\
        --task vi-x --reason "..."

The script is the worker-side writer of progress / result-ready / failed
events and moves the task through the state machine exactly as the ledger's
transition table allows: a progress event from `routed` moves the task to
`running`; from `running` it appends without a state change. It never chats.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sqlite3
import sys
from datetime import datetime, timezone
from typing import NoReturn

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _member_tenant_guard  # noqa: E402  (member-tenant fence, C32)

# ---------------------------------------------------------------------------
# BEGIN SHARED LEDGER HELPER
# Byte-identical in route_task.py, task_telemetry.py, task_input.py,
# task_complete.py and task_transcribe.py; the sync test
# (tests/test_worker_scripts.py) asserts equality across all five copies.
# Edit all five together, never one.
# Opens the ledger the API server owns; NEVER creates or alters schema.
# ---------------------------------------------------------------------------
TASK_STATES = ['received', 'transcribing', 'routed', 'running', 'awaiting_input',
               'transcribe_failed', 'done', 'failed', 'cancelled']
TASK_EVENT_KINDS = ['task.received', 'task.routed', 'task.progress', 'task.input_needed',
                    'task.input_received', 'task.result_ready', 'task.completed',
                    'task.failed', 'task.cancelled', 'task.rerouted', 'task.transcribed']
INPUT_KINDS = ['secret', 'text', 'choice', 'oauth', 'file', 'confirm', 'form']
# Router-decline logging (2026-10-16): WHY the routing brain produced no
# judgment and the floor placed the task, closed vocabulary (the pa twin is
# ROUTING_DECLINE_CAUSES in pa/src/lib/routing-provenance.ts — the two must
# stay byte-identical). Recorded on tasks.router_decline (schema v21) in the
# SAME transition_task UPDATE as routing_reason.
ROUTER_DECLINE_CAUSES = ['timeout', 'schema-reject', 'below-confidence', 'unavailable']
# Mirrors the ledger's transition table (source state -> allowed targets);
# done/cancelled are terminal; failed/transcribe_failed leave only by the operator's cancel.
TASK_TRANSITIONS = {
    'received': ['routed', 'running', 'failed', 'cancelled'],
    'transcribing': ['received', 'transcribe_failed', 'cancelled'],
    'routed': ['routed', 'running', 'done', 'failed', 'cancelled'],
    'running': ['routed', 'awaiting_input', 'done', 'failed', 'cancelled'],
    'awaiting_input': ['routed', 'running', 'failed', 'cancelled'],
    'transcribe_failed': ['cancelled'],
    'done': [],
    'failed': ['cancelled'],
    'cancelled': [],
}
# The terminal set: a task in one of these never resumes work (its only
# exit, if any, is the operator's dismissal to cancelled). Re-derived from
# TASK_TRANSITIONS by tests/test_worker_scripts.py.
TERMINAL_TASK_STATES = ('done', 'failed', 'cancelled', 'transcribe_failed')
# Supersede-pointer payload keys on task.cancelled events (NOT a tasks
# column). A pointer naming the cancelled task itself is repaired at write
# time (transition_task) — see the self-reference guard there.
SUPERSEDE_POINTER_KEYS = ("superseded_by", "started_instead_as", "redirected_by")


def pa_home() -> str:
    """PA_HOME from env or ~/.pa (same resolution as the other pa python helpers)."""
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def ledger_path() -> str:
    return os.path.join(pa_home(), "voice-inbox", "ledger.sqlite")


def open_ledger() -> sqlite3.Connection:
    """Open the existing ledger read/write with the production pragmas.

    Refuses to create anything: a missing or schema-less file means the API
    server has not started yet, and the worker scripts must not invent the
    schema — the sync test pins them to the ledger's own SQL instead.
    """
    path = ledger_path()
    if not os.path.exists(path):
        fail("ledger missing: start the server first")
    conn = sqlite3.connect(path, timeout=3)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 3000")
    conn.execute("PRAGMA journal_mode = WAL")
    has_tasks = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'"
    ).fetchone()
    if not has_tasks:
        conn.close()
        fail("ledger missing: start the server first")
    return conn


def now_iso() -> str:
    """UTC ISO-8601 with milliseconds and Z suffix (the TS writers' toISOString shape)."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ref_id() -> str:
    """`s-<12 hex>` — the ref-ID every event carries, minted by its writer."""
    return "s-" + secrets.token_hex(6)


# Conversation summary lines (AI-222). Clamps are the ledger's, not a per-script
# choice; the TS twins are CONVERSATION_TITLE_MAX / _RECAP_MAX / _NEXT_ACTION_MAX
# in src/ledger.ts.
TITLE_MAX = 60
RECAP_MAX = 400
NEXT_ACTION_MAX = 200

# A caller that meant "clear" but passed none-leading filler instead of
# omitting --next (e.g. "None.", "None — verified in the app", "n/a",
# "no action needed - retried automatically") must not stick as a Needs
# You-forever flag: any non-null next_action makes an already-done
# conversation read Needs You (src/ledger.ts nextActionActionable), and
# nothing else ever clears it. The match is on the LEADING clause only —
# anything after the leading none-ish word is commentary — with ONE
# carve-out: "Nothing urgent — <real action>" stores verbatim (the hedge
# hides a real dated ask). Write-side normalizes ONLY this none family:
# agent-work asks still store verbatim — the read side suppresses their
# chip; the stored record stays honest (2026-09-23 spec).
_NEXT_ACTION_NONE_LEADING_RE = re.compile(
    r"^(none|n/?a|nil|null|undefined|no (further )?action)\b|^(nothing)\b", re.IGNORECASE)
_NOTHING_URGENT_RE = re.compile(r"^nothing urgent\b", re.IGNORECASE)


def _next_action_is_filler(value: str) -> bool:
    normalized = re.sub(r"[.\s]+$", "", value.strip()).lower()
    if _NOTHING_URGENT_RE.match(normalized):
        return False
    return _NEXT_ACTION_NONE_LEADING_RE.match(normalized) is not None


# Sticky summary lines (title/recap churn guard): workers resend --title/
# --recap on EVERY completion, so the conversation listing re-phrased all day.
# The write path (set_conversation_meta below; TS twin setConversationMeta in
# src/ledger.ts — same constants, same gates, edit both together) refuses
# paraphrase-level rewrites and rate-limits genuine changes; --revise-summary
# overrides. On a pre-migration ledger (no *_updated_at columns) the AGE gates
# pass inert — the containment gates still apply and nothing is stamped.
TITLE_STICKY_MIN_OVERLAP = 0.5
RECAP_STICKY_MIN_OVERLAP = 0.6
TITLE_STICKY_MIN_AGE_HOURS = 6
RECAP_STICKY_MIN_AGE_MINUTES = 60
# Operator ruling (2026-10-30): conversation title and recap capture the
# conversation's history and depth, not whatever topic was discussed in the
# newest ask. A worker resending an entirely new topic (< 0.2 / 0.15 containment
# vs stored) on a conversation with >= 6 tasks is refused unless --revise-summary
# was passed explicitly.
TITLE_FLIP_MAX_OVERLAP = 0.2
RECAP_FLIP_MAX_OVERLAP = 0.15
FLIP_GUARD_MIN_CONVERSATION_TASKS = 6
_SUMMARY_STOPWORDS = frozenset("""a an the and or of in on for to is are was were be been
being with at by it its this that these those as from but not new now your you we our my
me""".split())
_SUMMARY_TOKEN_NONALNUM_RE = re.compile(r"[^a-z0-9]")


def summary_tokens(text: str) -> set[str]:
    """Lowercased alphanumeric tokens (stopwords and single-character tokens
    dropped) — the containment input for the sticky gates. Mirrors the TS
    summaryTokens in src/ledger.ts."""
    return {tok for tok in _SUMMARY_TOKEN_NONALNUM_RE.sub(" ", str(text or "").lower()).split()
            if len(tok) > 1 and tok not in _SUMMARY_STOPWORDS}


def summary_containment(cand_tokens: set[str], stored_tokens: set[str]) -> float:
    """|cand ∩ stored| / max(1, min(|cand|, |stored|)); 0.0 when either set is
    empty. Mirrors the TS summaryContainment."""
    if not cand_tokens or not stored_tokens:
        return 0.0
    return len(cand_tokens & stored_tokens) / max(1, min(len(cand_tokens), len(stored_tokens)))


def summary_age_hours(stamp: str | None, now_ts: str) -> float:
    """Hours between an ISO stamp and `now_ts`; infinite when the stamp is
    missing, empty or unparseable — the sticky age gate then passes. Mirrors
    the TS summaryAgeHours."""
    if not stamp:
        return float("inf")
    try:
        then = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        now = datetime.fromisoformat(str(now_ts).replace("Z", "+00:00"))
    except ValueError:
        return float("inf")
    if then.tzinfo is None:
        then = then.replace(tzinfo=timezone.utc)
    return (now - then).total_seconds() / 3600.0


def set_conversation_meta(conn, conversation_id: str, tenant_id: str, ts: str,
                          title: str | None = None, recap: str | None = None,
                          next_action: object = "__keep__",
                          title_if_absent: bool = False,
                          force: bool = False) -> None:
    """Partial upsert of one conversation's summary lines.

    Supplied values write (clamped); omitted ones are untouched. `next_action`
    takes the sentinel "__keep__" for "not supplied", None for "clear", a string
    for "set". `title_if_absent` writes the title only when none is stored — the
    routing worker's title is an INITIAL title and must never overwrite one a
    working worker chose (AI-222 D4). Caller counts differ per copy and are
    tracked in each file: task_complete.py's copy went caller-less in the
    2026-11-16 D3 fix (a guest card does not name the house), while
    route_task.py's copy keeps its three live route-time callers (feedback
    default, --title, formed name); the parameter
    and its initial-only semantics stay as helper capability, pinned by
    `test_sticky_conversation_meta.py`. A none-leading filler string ("None.",
    "None — verified", "n/a", ...) normalizes to a clear, same as omitting
    --next; "Nothing urgent — <real action>" stores verbatim.

    Sticky gates (title/recap churn guard): the existing row is READ first, and
    a paraphrase-level rewrite (token containment >= TITLE_STICKY_MIN_OVERLAP /
    RECAP_STICKY_MIN_OVERLAP vs the stored value) is refused, as is a genuine
    change inside the rate window (titles 6h, recaps 60min — read off the
    title_updated_at/recap_updated_at columns when they exist). A write that
    passes stamps its column; `force` bypasses BOTH gates (still stamps). A
    fully-suppressed patch writes nothing — not even the row.
    """
    cols = {row[1] for row in conn.execute("PRAGMA table_info(conversation_meta)").fetchall()}
    selectable = [c for c in ("title", "recap", "title_updated_at", "recap_updated_at")
                  if c in cols]
    row = conn.execute(
        "SELECT " + ", ".join(selectable) + " FROM conversation_meta WHERE conversation_id = ?",
        (conversation_id,)).fetchone()
    values = dict(zip(selectable, row)) if row is not None else {}
    stored_title = (values.get("title") or "").strip()
    stored_recap = (values.get("recap") or "").strip()
    title_age_h = (summary_age_hours(values.get("title_updated_at"), ts)
                   if "title_updated_at" in cols else float("inf"))
    recap_age_h = (summary_age_hours(values.get("recap_updated_at"), ts)
                   if "recap_updated_at" in cols else float("inf"))
    task_count = 0
    try:
        trow = conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE conversation_id = ?",
            (conversation_id,)).fetchone()
        if trow is not None:
            task_count = trow[0] or 0
    except (sqlite3.OperationalError, sqlite3.DatabaseError):
        task_count = 0
    sets: list[str] = []
    params: list[object] = []
    if title is not None:
        value = title.strip()[:TITLE_MAX]
        suppressed = bool(stored_title) and not force and (
            title_if_absent
            or summary_containment(summary_tokens(value), summary_tokens(stored_title))
            >= TITLE_STICKY_MIN_OVERLAP
            or title_age_h < TITLE_STICKY_MIN_AGE_HOURS)
        if not suppressed and bool(stored_title) and not force and not title_if_absent:
            title_overlap = summary_containment(summary_tokens(value), summary_tokens(stored_title))
            if (task_count >= FLIP_GUARD_MIN_CONVERSATION_TASKS
                    and title_overlap < TITLE_FLIP_MAX_OVERLAP):
                print(
                    f"title flip guard: '{value}' shares too little with stored '{stored_title}'; "
                    "the title must capture the whole conversation — resend the stored title, "
                    "or pass --revise-summary only if the ENTIRE conversation's subject moved"
                )
                suppressed = True
        if not suppressed:
            sets.append("title = ?")
            params.append(value)
            if "title_updated_at" in cols:
                sets.append("title_updated_at = ?")
                params.append(ts)
    if recap is not None:
        value = recap.strip()[:RECAP_MAX]
        suppressed = bool(stored_recap) and not force and (
            summary_containment(summary_tokens(value), summary_tokens(stored_recap))
            >= RECAP_STICKY_MIN_OVERLAP
            or recap_age_h < RECAP_STICKY_MIN_AGE_MINUTES / 60.0)
        if not suppressed and bool(stored_recap) and not force:
            recap_overlap = summary_containment(summary_tokens(value), summary_tokens(stored_recap))
            if (task_count >= FLIP_GUARD_MIN_CONVERSATION_TASKS
                    and recap_overlap < RECAP_FLIP_MAX_OVERLAP):
                print(
                    f"recap flip guard: '{value}' shares too little with stored '{stored_recap}'; "
                    "keep the conversation's core subject in the line and add the newest state; "
                    "--revise-summary only if the whole conversation moved"
                )
                suppressed = True
        if not suppressed:
            sets.append("recap = ?")
            params.append(value)
            if "recap_updated_at" in cols:
                sets.append("recap_updated_at = ?")
                params.append(ts)
    if next_action != "__keep__":
        sets.append("next_action = ?")
        params.append(None if next_action is None
                      else (None if _next_action_is_filler(str(next_action))
                            else (str(next_action).strip()[:NEXT_ACTION_MAX] or None)))
    if not sets:
        return
    conn.execute(
        "INSERT OR IGNORE INTO conversation_meta"
        " (conversation_id, tenant_id, updated_at) VALUES (?, ?, ?)",
        (conversation_id, tenant_id, ts),
    )
    sets.append("updated_at = ?")
    params.append(ts)
    params.append(conversation_id)
    conn.execute(
        "UPDATE conversation_meta SET " + ", ".join(sets) + " WHERE conversation_id = ?",
        params,
    )


def emit(result: dict) -> None:
    """One JSON line on stdout (ascii-escaped; zero console-encoding risk)."""
    print(json.dumps({"ok": True, **result}))


def fail(message: str, code: int = 1) -> NoReturn:
    print(json.dumps({"ok": False, "error": message}))
    raise SystemExit(code)


# Guarded transitions (thread lifecycle, 2026-09-17). Every worker-side state
# change goes through transition_task(): ONE UPDATE whose WHERE names the legal
# source states from TASK_TRANSITIONS (plus an optional caller predicate that
# can only narrow), a rowcount check, and the paired event, all inside one
# BEGIN IMMEDIATE transaction. Zero rows = refusal: nothing is written and the
# script exits 1. Mirrors src/ledger.ts transitionTask: entering routed clears
# the worker identity; leaving awaiting_input for any state but running expires
# the task's OWN pending asks (cancelled when the target is cancelled).


def begin_immediate(conn) -> None:
    """Take the ledger write lock now, so every read that follows sees the
    state the write will see. No-op when a transaction is already open."""
    if conn.in_transaction:
        return
    try:
        conn.execute("BEGIN IMMEDIATE")
    except sqlite3.OperationalError as exc:
        fail(f"ledger busy: {exc}")


def source_states_for(to_state: str) -> list[str]:
    """Every state TASK_TRANSITIONS allows into `to_state`, in TASK_STATES order."""
    return [state for state in TASK_STATES if to_state in TASK_TRANSITIONS.get(state, [])]


def transition_task(conn, task_id: str, to_state: str, event_kind: str | None,
                    payload: dict | None = None, summary: str | None = None,
                    sets: list | None = None, narrow: str | None = None,
                    narrow_params: tuple = (), refuse=None,
                    allow_done_with_live_run: bool = False,
                    allow_received_with_glance: bool = False,
                    allow_failed_turn_member: bool = False,
                    allow_dispatch_suspended: bool = False,
                    allow_parked_followup: bool = False) -> tuple[str | None, str]:
    """Move one task to `to_state` atomically and write its paired event.

    `sets` holds extra `(sql_fragment, value)` assignments, each fragment with
    exactly one `?` (e.g. `("result_short = COALESCE(?, result_short)", s)`).
    `narrow` is an extra SQL predicate ANDed onto the source-state gate; it may
    only narrow the gate. `refuse(state)` builds the refusal message from the
    task's current state. `event_kind` None writes no event (task_input.py
    cancel's documented no-event withdrawal). Returns (ref_id or None, ts).

    `allow_done_with_live_run` carries the ONE conditional edge the static
    table cannot express (2026-10-29): done -> cancelled, and only when the
    CALLER has proven a live async-work registry row names this task (the
    stop control on a done turn whose background run still works — routes.ts
    passes the TS twin after reading the registry). Refused for any other
    target. Without it a done answer is history and stays untouchable.

    `allow_received_with_glance` carries the second such edge (2026-10-31,
    Glance pre-check, brief 01-glance-core): received -> done with the
    `--glance` flag — a status ping the Glance layer answered WITHOUT routing
    it to any worker. `--glance` is the sanction: without it a received task
    still cannot complete (it must be routed or run first).

    `allow_failed_turn_member` carries the third such edge (2026-11-02,
    fulfillment audit): failed -> done, and ONLY through the turn closure's
    caller-proven proof that the member's own turn marker names the caller's
    group (the merged reply answered it). Without it failed stays terminal —
    it means genuinely unanswered.

    `allow_parked_followup` carries the conditional edge (2026-12-01, covered
    follow-up): received -> done, and ONLY through `close_parked_followups`
    when the caller proves the target is a waiting parked follow-up of the
    same conversation and tenant (the reply answered it). Refused for any
    other target; without it `received` still cannot complete.
    """
    sources = source_states_for(to_state)
    if not sources:
        fail(f"no state may move to {to_state}")
    if allow_done_with_live_run and to_state != "cancelled":
        fail("allow_done_with_live_run applies only to a move to cancelled")
    if allow_received_with_glance and to_state != "done":
        fail("allow_received_with_glance applies only to a move to done")
    if allow_failed_turn_member and to_state != "done":
        fail("allow_failed_turn_member applies only to a move to done")
    if allow_dispatch_suspended and to_state != "done":
        fail("allow_dispatch_suspended applies only to a move to done")
    if allow_parked_followup and to_state != "done":
        fail("allow_parked_followup applies only to a move to done")
    begin_immediate(conn)
    row = conn.execute(
        "SELECT tenant_id, state FROM tasks WHERE task_id = ?", (task_id,)
    ).fetchone()
    if row is None:
        fail(f"task not found: {task_id}")
    tenant_id, prior_state = row[0], row[1]
    ts = now_iso()
    assignments = ["state = ?", "updated_at = ?"]
    params: list[object] = [to_state, ts]
    for fragment, value in (sets or []):
        assignments.append(fragment)
        params.append(value)
    if to_state == "routed":
        assignments.append("worker_resource = NULL")
        assignments.append("worker_dispatch_id = NULL")
    where = "task_id = ? AND state IN (" + ", ".join("?" for _ in sources) + ")"
    if allow_done_with_live_run:
        # The conditional edge: a done turn whose detached background run is
        # still live is the stop control's target — the caller proves the live
        # registry row; the gate only refuses the blanket case.
        where = "task_id = ? AND (state IN (" + ", ".join("?" for _ in sources) + ") OR state = 'done')"
    elif allow_received_with_glance:
        # The glance edge: an unrouted status ping completed by the Glance
        # pre-check (brief 01-glance-core). Only --glance opens it.
        where = "task_id = ? AND (state IN (" + ", ".join("?" for _ in sources) + ") OR state = 'received')"
    elif allow_failed_turn_member:
        # The turn-member edge (2026-11-02, fulfillment audit): a merged-reply
        # member whose own dispatch failed before the anchor's single
        # completion is closed done THROUGH the turn closure only — the
        # caller (close_turn_members) proved the member's own turn marker
        # carries the same group. Without the flag failed stays terminal
        # (genuinely unanswered).
        where = "task_id = ? AND (state IN (" + ", ".join("?" for _ in sources) + ") OR state = 'failed')"
    elif allow_dispatch_suspended:
        # The suspension pair (WP-1, member-tenant leak fence, 2026-11-18):
        # the containment gate closes a member task received->done or
        # transcribing->done with a notice BEFORE routing. ONE python flag
        # serves both TS rows (ledger.ts TASK_CONDITIONAL_TRANSITIONS
        # dispatch_suspended / dispatch_suspended_transcribing); without the
        # flag the two moves stay refused.
        where = ("task_id = ? AND (state IN (" + ", ".join("?" for _ in sources) + ")"
                 " OR state IN ('received', 'transcribing'))")
    elif allow_parked_followup:
        # The parked follow-up edge (2026-12-01): a waiting message of the
        # same conversation closed alongside the reply that answered it
        # (`routed` is already in `sources` for `done`; this opens `received`).
        where = "task_id = ? AND (state IN (" + ", ".join("?" for _ in sources) + ") OR state = 'received')"
    params.append(task_id)
    params.extend(sources)
    if narrow:
        where += " AND (" + narrow + ")"
        params.extend(narrow_params)
    cursor = conn.execute(
        "UPDATE tasks SET " + ", ".join(assignments) + " WHERE " + where, params)
    if cursor.rowcount != 1:
        current = conn.execute(
            "SELECT state FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        state = current[0] if current is not None else "missing"
        fail(refuse(state) if refuse is not None
             else f"task {task_id} is {state}; it cannot move to {to_state}")
    if prior_state == "awaiting_input" and to_state != "running":
        conn.execute(
            "UPDATE input_requests SET status = ?, answered_at = ?"
            " WHERE task_id = ? AND tenant_id = ? AND status = 'pending'",
            ("cancelled" if to_state == "cancelled" else "expired", ts, task_id, tenant_id))
    ref_id = None
    if event_kind is not None:
        event_payload = payload
        if event_kind == "task.cancelled" and payload:
            # Supersede pointers must never name the cancelled task itself —
            # a self-reference dead-ends every chain-following consumer
            # (incident vi-c41422d7f746, 2026-10-19: a landed batch head
            # discarded from its own keep set was superseded by ids[0] —
            # itself). Repair, not refuse: the cancel itself is legitimate
            # and must land; only the pointer is corrupt.
            self_pointing = [key for key in SUPERSEDE_POINTER_KEYS
                             if payload.get(key) == task_id]
            if self_pointing:
                print(
                    "supersede_self_reference_stripped: task "
                    f"{task_id} was cancelled with supersede pointer(s) "
                    f"{', '.join(self_pointing)} naming itself; the "
                    "self-naming key(s) were dropped",
                    file=sys.stderr)
                event_payload = {key: value for key, value in payload.items()
                                 if key not in self_pointing}
        ref_id = make_ref_id()
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (tenant_id, task_id, ref_id, event_kind, summary,
             json.dumps(event_payload or {}, ensure_ascii=False), ts))
    return ref_id, ts


# Flags that take a value. A value starting with a single dash — topic keys do
# (`-100..._<thread>`), and reasons/previews may — would otherwise be eaten by
# argparse as an option string; normalize_argv joins such pairs into
# `--flag=value` form. Double-dash tokens are real flags and stay untouched.
VALUE_FLAGS = ("--task", "--topic", "--reason", "--step", "--preview", "--summary", "--short",
               "--kind", "--prompt", "--param", "--steps-file", "--request", "--event", "--transcript",
               "--engine", "--title", "--recap", "--next", "--attach", "--suggest", "--structured",
               "--skill", "--long", "--long-file", "--home-topic",
               "--worker-cli", "--worker-model", "--worker-effort",
                "--sub-worker-effort")


def normalize_argv(argv: list[str] | None) -> list[str]:
    if argv is None:
        argv = sys.argv[1:]
    normalized: list[str] = []
    index = 0
    while index < len(argv):
        token = argv[index]
        if (token in VALUE_FLAGS and index + 1 < len(argv)
                and argv[index + 1].startswith("-")
                and not argv[index + 1].startswith("--")):
            normalized.append(f"{token}={argv[index + 1]}")
            index += 2
        else:
            normalized.append(token)
            index += 1
    return normalized


for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError, OSError):
        pass
# END SHARED LEDGER HELPER


# Event kinds this script may write; everything else in the vocabulary is
# owned by the API (received / input_received / cancelled), route_task.py
# (routed / rerouted), task_input.py (input_needed) or task_complete.py
# (completed).
TELEMETRY_EVENT_KINDS = ["task.progress", "task.result_ready", "task.failed"]

# Progress steps carry the FULL plain-language update (2026-10-18 operator
# request; the prompt bullet forbids truncation and ellipses) — 2000 is a
# runaway backstop, never hit by a real 1-3-sentence update, NOT the old
# 60-char clamp. The PWA clamps DISPLAY above 80 chars (tap to expand).
STEP_MAX = 2000
PREVIEW_MAX = 200
FAILED_REASON_MAX = 300
EVENT_SUMMARY_MAX = 200


def _truncate(value: str, cap: int) -> str:
    """Clamp to `cap` chars on a word boundary with a trailing ellipsis
    (vi-812357cb75e5, 2026-09-24) — the same tail rule as the app's
    clipNotifBody and the pa web-push preview cut: an overlong value drops
    whole trailing words, so the work log never shows a mid-word slice like
    'starting br'. The ellipsis is reserved INSIDE `cap` (slice one char
    short, strip the trailing partial word, append '…'), so a clamped value
    never exceeds the cap — a single overlong token keeps the marker too.
    """
    if len(value) <= cap:
        return value
    return re.sub(r"\s+\S*$", "", value[:cap - 1]) + "…"


def write_event(conn: sqlite3.Connection, task: dict, kind: str,
                payload: dict, summary: str | None, ts: str) -> str:
    """Insert one event row; caller owns the open transaction."""
    ref_id = make_ref_id()
    conn.execute(
        "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        (task["tenant_id"], task["task_id"], ref_id, kind,
         _truncate(summary, EVENT_SUMMARY_MAX) if summary is not None else None,
         json.dumps(payload, ensure_ascii=False), ts),
    )
    return ref_id


# Failover worker attribution (2026-10-30). A CLI name is a short token; any
# other shape is never rendered into a work-log line (no switch line; the row
# is still stamped). Copy is plain language (the answer register).
WORKER_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,39}")
WORKER_SWITCH_FAILOVER_STEP = "The first helper stopped before finishing — another one picked the work up"
WORKER_SWITCH_OTHER_STEP = "Another helper took over the work"
# Closed reason vocabulary — produced ONLY by pa's hopReasonFor
# (pa/src/lib/routing-provenance.ts); any other value is ignored.
HOP_REASON_STEPS = {
    "limit": "The first helper reached its usage limit, so another one is continuing",
    "signin": "The first helper needs signing in again, so another one is continuing",
    "credit": "The first helper ran out of credit, so another one is continuing",
    "busy": "The first helper was overloaded, so another one is continuing",
}
SERVED_MODEL_RE = re.compile(r"[^\x00-\x1f\x7f]{1,120}")


def worker_attribution(resource: str, cli: str, model: str, effort: str) -> dict | None:
    """The dispatch identity that writes this event (payload `worker`). Same
    gate as the row's identity UPDATE (a resource) plus a CLI; model/effort
    only when known (never guessed)."""
    if not resource or not cli:
        return None
    attr = {"cli": cli}
    if model:
        attr["model"] = model
    if effort:
        attr["effort"] = effort
    return attr


def _json_object(text: str | None) -> dict:
    try:
        value = json.loads(text) if text else {}
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _payload_worker_cli(payload: dict) -> str | None:
    worker = payload.get("worker")
    if isinstance(worker, dict) and isinstance(worker.get("cli"), str) and worker["cli"].strip():
        return worker["cli"].strip()
    return None


def _skipped_entries(raw: str | None) -> list[str]:
    """WP-H (uniform lane lines, 2026-11-05): the cli/model candidates a free
    stack run tried and did not win with, for a run-level line's compact
    skipped summary (`sub_worker.skipped`, last 3). Wrong-shape entries are
    dropped, never guessed; a list with nothing valid stays empty."""
    if not raw:
        return []
    out: list[str] = []
    for entry in raw.split(","):
        entry = entry.strip()
        cli, sep, model = entry.partition("/")
        if not sep or not WORKER_NAME_RE.fullmatch(cli) or not SERVED_MODEL_RE.fullmatch(model):
            continue
        if entry not in out:
            out.append(entry)
    return out[-3:]


def sub_worker_attribution(run: str | None, cli: str | None, model: str | None,
                           skipped: str | None = None, effort: str | None = None) -> dict | None:
    """D13 (operator Q6, 2026-10-30): the free stack waterfall run that wrote
    this line (payload `sub_worker`) — never the hop that launched it. `run` is
    the run id (the lane's LANE_LOG_DIR basename = the async-work registry's
    laneId); cli/model only when the line is about one candidate. A run-level
    line (no candidate) carries either the run's last worker (cli/model) or —
    when no candidate won at all — the compact skipped summary (WP-H). A value
    of the wrong shape is dropped, never guessed; no valid run -> no key."""
    run = (run or "").strip()
    if not SERVED_MODEL_RE.fullmatch(run):
        return None
    attr = {"run": run}
    cli = (cli or "").strip()
    if WORKER_NAME_RE.fullmatch(cli):
        attr["cli"] = cli
        model = (model or "").strip()
        if SERVED_MODEL_RE.fullmatch(model):
            attr["model"] = model
        effort = (effort or "").strip()
        if effort and effort != "none":
            attr["effort"] = effort
    elif skipped:
        entries = _skipped_entries(skipped)
        if entries:
            attr["skipped"] = entries
    return attr


def _payload_sub_key(payload: dict) -> tuple | None:
    """The sub-worker identity the dedup keys on (D7 + D13); None on a hop line."""
    sub = payload.get("sub_worker")
    if not isinstance(sub, dict):
        return None
    return (sub.get("run"), sub.get("cli"), sub.get("model"), sub.get("effort"))


def served_model(task_id: str, model: str) -> None:
    """`served-model` command (2026-10-30, D12): record the model the RUN
    reported, row-only (no event), and only while the row still names THIS
    hop (worker_dispatch_id + worker_cli match the caller's env) on a running
    task. Advisory: a mismatch exits 0 with updated false."""
    resource = (os.environ.get("PA_WORKER_RESOURCE") or "").strip()
    dispatch_id = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip()
    cli = (os.environ.get("PA_WORKER_CLI") or "").strip()
    if not SERVED_MODEL_RE.fullmatch(model or ""):
        fail("--model must be 1-120 printable characters")
    updated = False
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            row = conn.execute(
                "SELECT state, worker_dispatch_id, worker_cli FROM tasks WHERE task_id = ?",
                (task_id,)).fetchone()
            if row is None:
                fail(f"task not found: {task_id}")
            if (resource and dispatch_id and cli and row["state"] == "running"
                    and (row["worker_dispatch_id"] or "") == dispatch_id
                    and (row["worker_cli"] or "") == cli):
                conn.execute("UPDATE tasks SET worker_model = ?, updated_at = ? WHERE task_id = ?",
                             (model, now_iso(), task_id))
                updated = True
    finally:
        conn.close()
    emit({"task_id": task_id, "kind": "served-model", "updated": updated})


def heartbeat(task_id: str) -> None:
    """Stamp tasks.last_heartbeat_at on a live task and nothing else: no event,
    no updated_at bump, no state change. Silent no-op on a pre-v30 ledger and
    on an unknown or terminal task."""
    conn = open_ledger()
    try:
        columns = [col[1] for col in conn.execute("PRAGMA table_info(tasks)").fetchall()]
        if "last_heartbeat_at" not in columns:
            return
        marks = ", ".join("?" for _ in TERMINAL_TASK_STATES)
        with conn:
            conn.execute(
                f"UPDATE tasks SET last_heartbeat_at = ? WHERE task_id = ? AND state NOT IN ({marks})",
                (now_iso(), task_id, *TERMINAL_TASK_STATES))
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Emit voice-inbox task telemetry")
    parser.add_argument("command", nargs="?", choices=["start", "progress", "served-model", "heartbeat"],
                        help="shorthand for the two progress forms (served-model stamps the run's reported model; heartbeat stamps liveness only)")
    parser.add_argument("--task", help="task id (vi-...)")
    parser.add_argument("--event", choices=TELEMETRY_EVENT_KINDS,
                        help="explicit event kind (alternative to the command form)")
    parser.add_argument("--step", help="progress update in plain language (a sentence or two); start with Planning/Building/Verifying to signal the phase")
    parser.add_argument("--preview", help="result preview, <=200 chars (task.result_ready)")
    parser.add_argument("--reason", help="failure reason, required for task.failed")
    parser.add_argument("--summary", help="model-phrased event summary, truncated to 200 chars")
    parser.add_argument("--model", help="served model reported by the run (served-model only)")
    parser.add_argument("--sub-worker-run", help="free stack run id: this progress line belongs to that background run, never to the calling hop (D13)")
    parser.add_argument("--sub-worker-cli", help="the run's candidate CLI the line is about (needs --sub-worker-run)")
    parser.add_argument("--sub-worker-model", help="the model that candidate was handed (needs --sub-worker-cli)")
    parser.add_argument("--sub-worker-skipped",
                        help="comma-separated cli/model candidates the run skipped, for a run-level line "
                             "when no candidate won (needs --sub-worker-run; refused with --sub-worker-cli)")
    parser.add_argument("--sub-worker-effort",
                        help="the effort the run's candidate was handed (needs --sub-worker-cli)")
    args = parser.parse_args(normalize_argv(argv))

    # Lane heartbeat (pa lane-engine idle ceiling): when dispatched under a
    # PWA lane worker, PA_LANE_HEARTBEAT_FILE names the run's worker tee file
    # and the ceiling reads its mtime as the run's liveness. devin/ACP
    # workers never stream their output to that tee, so every invocation —
    # even one that fails before any ledger work — touches it: a posted
    # progress event IS the heartbeat. Every error is silently ignored; this
    # must never break the emission itself.
    heartbeat_path = (os.environ.get("PA_LANE_HEARTBEAT_FILE") or "").strip()
    if heartbeat_path:
        try:
            open(heartbeat_path, "a").close()
            os.utime(heartbeat_path, None)
        except Exception:
            pass

    if not args.task:
        parser.error("--task is required")
    _member_tenant_guard.guard_task(args.task)
    if args.command == "heartbeat":
        heartbeat(args.task)
        return
    # D13: the presence of --sub-worker-run (any value) makes this a sub-worker
    # call — a background run's progress step, never a hop's.
    sub_call = args.sub_worker_run is not None
    if sub_call and (args.command in ("start", "served-model")
                     or (args.event or "task.progress") != "task.progress"):
        parser.error("--sub-worker-run applies only to a progress step")
    if not sub_call and (args.sub_worker_cli is not None or args.sub_worker_model is not None
                         or args.sub_worker_skipped is not None):
        parser.error("--sub-worker-cli/--sub-worker-model/--sub-worker-skipped need --sub-worker-run")
    if args.sub_worker_skipped is not None and args.sub_worker_cli is not None:
        # WP-H: the skipped summary is for a run-level line — a line about one
        # candidate names that candidate (cli/model), never a skip list.
        parser.error("--sub-worker-skipped names the run's skips; it is refused with --sub-worker-cli")
    if args.command == "served-model":
        if not args.model:
            parser.error("--model is required for served-model")
        served_model(args.task, args.model)
        return
    if not args.command and not args.event:
        parser.error("give a command (start|progress) or --event <kind>")
    kind = args.event if args.event else "task.progress"
    if args.command == "progress" and not args.step:
        parser.error("--step is required for progress")
    if kind == "task.progress" and not args.step and args.command != "start":
        parser.error("--step is required for a progress event (use the start command for the default label)")
    if kind == "task.failed" and not args.reason:
        parser.error("--reason is required for task.failed")

    # The worker records its own identity. PA_WORKER_RESOURCE is the
    # worker-pids `skill` key (the LANE) and PA_WORKER_DISPATCH_ID is
    # this DISPATCH; a bare topic resource is reused by every message
    # in the topic, so a later kill needs both to prove it is still
    # aiming at the dispatch it meant. PA_WORKER_CLI / _MODEL / _EFFORT
    # (schema v15) are the answer's provenance, stamped by the
    # dispatching session's env; a NULL means the run was not
    # instrumented (fallback dispatches) and the PWA fails open.
    # PA_ROUTING_* (schema v16) are the serving turn's routing
    # metadata (decision / placement / target / steer / steer decider
    # / effort projection / pre-success failover count), stamped by
    # the same env path; absent env -> NULL, fail open. Later
    # progress events re-stamp (a steer or a re-resume) and the row
    # always names the hop serving now, while each hop's HISTORY is kept
    # separately: a per-event `worker` plus a `worker_switch` line (D9).
    # Within ONE hop (same dispatch id) a stored non-NULL worker_model is
    # kept (D9/D12). task.failed stamps the same way (2026-09-22)
    # — a failed run still has provenance of record.
    # PA_ROUTING_RESUME (schema v22, routing-brain-owns-dispatch
    # 2026-10-19) is how the resume/fresh decision on a continuation
    # turn was made; anything outside the closed five-word vocabulary
    # stamps NULL (the router_confidence high/low pattern).
    # Written together in one UPDATE so the set can never be
    # half-recorded.
    resource = (os.environ.get("PA_WORKER_RESOURCE") or "").strip()
    dispatch_id = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip()
    cli = (os.environ.get("PA_WORKER_CLI") or "").strip()
    model = (os.environ.get("PA_WORKER_MODEL") or "").strip()
    effort = (os.environ.get("PA_WORKER_EFFORT") or "").strip()
    router_decision = (os.environ.get("PA_ROUTING_DECISION") or "").strip()
    router_placement = (os.environ.get("PA_ROUTING_PLACEMENT") or "").strip()
    router_target = (os.environ.get("PA_ROUTING_TARGET") or "").strip()
    router_steer = (os.environ.get("PA_ROUTING_STEER") or "").strip()
    router_steer_by = (os.environ.get("PA_ROUTING_STEER_BY") or "").strip()
    router_effort_proj = (os.environ.get("PA_ROUTING_EFFORT_PROJ") or "").strip()
    router_failovers = (os.environ.get("PA_ROUTING_FAILOVERS") or "").strip()
    router_confidence = (os.environ.get("PA_ROUTING_CONFIDENCE") or "").strip()
    router_resume = (os.environ.get("PA_ROUTING_RESUME") or "").strip()
    router_resume = (
        router_resume if router_resume in (
            "router-resume", "router-fresh", "floor-resume",
            "floor-fresh", "premise-failed") else "")
    # PA_ROUTING_OPERATOR_SELECT (schema v24, operator model select
    # 2026-11-13; 'unavailable' added by prompt-model-steering 2026-12-06):
    # whether the serving turn HONORED the conversation's operator pick —
    # 'operator' (answered as asked) | 'overridden' (something else answered)
    # | 'unavailable' (a parseable pick existed but did not resolve — ban,
    # bench, prefs-disabled, catalog-less model); anything outside the closed
    # three-word vocabulary stamps NULL (the router_resume pattern).
    router_operator_select = (os.environ.get("PA_ROUTING_OPERATOR_SELECT") or "").strip()
    router_operator_select = (
        router_operator_select
        if router_operator_select in ("operator", "overridden", "unavailable")
        else "")
    # PA_ROUTING_MODEL_SOURCE (schema v31, prompt-model-steering 2026-12-06):
    # why a BARE pick's model serves — 'prefs-row' (an explicit non-false
    # prefs row exists for the resolved id) | 'worker-default' (the worker's
    # own default filled it). Rides ONLY bare picks — a pick that names a
    # model is its own source — and anything outside the closed two-word
    # vocabulary stamps NULL (the same fail-open pattern).
    router_model_source = (os.environ.get("PA_ROUTING_MODEL_SOURCE") or "").strip()
    router_model_source = (
        router_model_source if router_model_source in ("prefs-row", "worker-default") else "")
    hop_from = (os.environ.get("PA_ROUTING_HOP_FROM") or "").strip()
    hop_reason = (os.environ.get("PA_ROUTING_HOP_REASON") or "").strip()
    hop_reason = hop_reason if hop_reason in HOP_REASON_STEPS else ""
    if sub_call:
        # D13 (operator Q6): a free stack run's line is never the launching
        # hop's. A run started from a worker's shell inherits that worker's
        # PA_WORKER_*/PA_ROUTING_* env; ignoring it HERE, in the one writer,
        # means no payload.worker, no worker_switch line and no identity
        # UPDATE whatever env the caller carries — the flags-over-env rule
        # task_complete.py's --worker-* flags already follow.
        resource = dispatch_id = cli = model = effort = ""
        hop_from = hop_reason = ""

    step = args.step if args.step else ("started" if args.command == "start" else None)
    bare_start = args.command == "start" and not args.step
    worker_attr = (worker_attribution(resource, cli, model, effort)
                   if kind in ("task.progress", "task.failed") else None)
    payload: dict
    if kind == "task.progress":
        payload = {"step": _truncate(step, STEP_MAX)}
    elif kind == "task.result_ready":
        payload = {"preview": _truncate(args.preview, PREVIEW_MAX)} if args.preview else {}
    else:  # task.failed — reason is required (checked above)
        payload = {"reason": _truncate(args.reason, FAILED_REASON_MAX)}
    if worker_attr is not None:
        payload["worker"] = worker_attr
    if sub_call:
        sub_attr = sub_worker_attribution(args.sub_worker_run, args.sub_worker_cli, args.sub_worker_model,
                                          args.sub_worker_skipped, args.sub_worker_effort)
        if sub_attr is not None:
            payload["sub_worker"] = sub_attr

    summary_text = _truncate(args.summary, EVENT_SUMMARY_MAX) if args.summary is not None else None
    conn = open_ledger()
    try:
        with conn:
            # The read happens inside the write lock (begin_immediate), so the
            # non-transitional paths below check a state no writer can change
            # under them; transitions are gated by transition_task's UPDATE.
            begin_immediate(conn)
            row = conn.execute(
                "SELECT * FROM tasks WHERE task_id = ?", (args.task,)
            ).fetchone()
            if row is None:
                fail(f"task not found: {args.task}")
            task = dict(row)
            state = task["state"]
            ts = now_iso()
            ref_id = None

            if sub_call and state != "running":
                # D13: a background run never moves a task (no routed -> running
                # flip, no resurrected turn); the lane's `|| true` swallows this.
                fail(f"task {args.task} is {state}; a background run's progress is accepted only while the task is running")

            worker_changed = False
            if worker_attr is not None and state == "running":
                stored_cli = (task.get("worker_cli") or "").strip()
                if (stored_cli and stored_cli != cli
                        and WORKER_NAME_RE.fullmatch(stored_cli)
                        and WORKER_NAME_RE.fullmatch(cli)):
                    worker_changed = True
                    failover = hop_from == stored_cli
                    switch = {"from": stored_cli, "to": cli}
                    if failover:
                        switch["failover"] = True
                        if hop_reason:
                            switch["reason"] = hop_reason
                    stored_model = (task.get("worker_model") or "").strip()
                    stored_effort = (task.get("worker_effort") or "").strip()
                    if stored_model:
                        switch["from_model"] = stored_model
                    if stored_effort:
                        switch["from_effort"] = stored_effort
                    already = False
                    if not failover:
                        for (prior_json,) in conn.execute(
                                "SELECT payload_json FROM events WHERE task_id = ?"
                                " AND kind = 'task.progress' AND payload_json LIKE '%\"worker_switch\"%'",
                                (args.task,)).fetchall():
                            prior = _json_object(prior_json).get("worker_switch")
                            if (isinstance(prior, dict) and prior.get("from") == stored_cli
                                    and prior.get("to") == cli):
                                already = True
                                break
                    if not already:
                        if failover:
                            template = HOP_REASON_STEPS.get(hop_reason, WORKER_SWITCH_FAILOVER_STEP)
                        else:
                            template = WORKER_SWITCH_OTHER_STEP
                        write_event(conn, task, "task.progress",
                                    {"step": template.format(from_cli=stored_cli, to_cli=cli),
                                     "worker_switch": switch, "worker": worker_attr},
                                    None, ts)

            if kind == "task.progress":
                duplicate_ref = None
                if state == "running" and not bare_start:
                    # Dedup (B8 2026-10-30, re-keyed rev 2 + D13): an identical step
                    # from the SAME attributed worker and the SAME free stack
                    # sub-worker on a running task writes no second event (reuses
                    # the matched ref); the identity UPDATE below always runs. The
                    # bare `start` shorthand has its own branch.
                    recent = conn.execute(
                        "SELECT payload_json, ref_id FROM events WHERE task_id = ? AND kind = 'task.progress'"
                        " ORDER BY event_id DESC LIMIT 1",
                        (args.task,)).fetchone()
                    if recent is not None:
                        recent_payload = _json_object(recent[0])
                        if (recent_payload.get("step") == payload["step"]
                                and _payload_worker_cli(recent_payload) == (worker_attr or {}).get("cli")
                                and _payload_sub_key(recent_payload) == _payload_sub_key(payload)):
                            duplicate_ref = recent[1]
                if state in ("routed", "received"):
                    # The first progress checkpoint moves the task to running —
                    # covers both the routed shortcut and the received->running
                    # transcribed-while-worker-already-progressing shortcut.
                    ref_id, ts = transition_task(
                        conn, args.task, "running", kind, payload, summary=summary_text,
                        narrow="state IN ('received', 'routed')",
                        refuse=lambda s: (f"task {args.task} is {s}; a progress event is valid "
                                          "from received, routed or running"))
                elif state != "running":
                    fail(f"task {args.task} is {state}; a progress event is valid "
                         "from received, routed or running")
                elif duplicate_ref is not None:
                    ref_id = duplicate_ref
                elif bare_start:
                    if worker_changed:
                        # Q3 (2026-10-30): this bare start changed the worker —
                        # the switch line was written above and this hop's own
                        # `started` line is written by the final write below;
                        # no reuse.
                        pass
                    else:
                        # Dead-dispatch resurrection (voice-inbox-fallback.ts, 2026-09-22)
                        # re-dispatches a `running` task to a fresh worker, whose route
                        # injection unconditionally opens with the bare `start` call —
                        # the task is already running from the dead worker's own earlier
                        # `start`, so writing a second "Started" event would duplicate
                        # the work-log line the operator sees. No-op: reuse the existing
                        # started checkpoint's ref_id instead of writing a new one.
                        existing = conn.execute(
                            "SELECT ref_id FROM events WHERE task_id = ? AND kind = 'task.progress'"
                            " ORDER BY event_id ASC LIMIT 1",
                            (args.task,)).fetchone()
                        if existing is not None:
                            ref_id = existing[0]
            elif kind == "task.failed":
                ref_id, ts = transition_task(
                    conn, args.task, "failed", kind, payload, summary=summary_text,
                    refuse=lambda s: f"task {args.task} is {s}; it cannot fail (terminal)")
            else:  # task.result_ready — an in-flight announcement, no state change
                if state in TERMINAL_TASK_STATES:
                    fail(f"task {args.task} is {state}; no further events are accepted")

            # Phase B: the column exists only once the server has migrated the
            # ledger; a probe keeps progress events working on an older file.
            task_columns = [col[1] for col in conn.execute("PRAGMA table_info(tasks)").fetchall()]
            has_confidence_col = "router_confidence" in task_columns
            has_resume_col = "router_resume" in task_columns
            has_operator_select_col = "router_operator_select" in task_columns
            has_model_source_col = "router_model_source" in task_columns
            if kind in ("task.progress", "task.failed") and resource:
                confidence_sql = " router_confidence = ?," if has_confidence_col else ""
                confidence_params = (
                    (router_confidence if router_confidence in ("high", "low") else None,)
                    if has_confidence_col else ())
                resume_sql = " router_resume = ?," if has_resume_col else ""
                resume_params = (
                    (router_resume or None,) if has_resume_col else ())
                operator_select_sql = " router_operator_select = ?," if has_operator_select_col else ""
                operator_select_params = (
                    (router_operator_select or None,) if has_operator_select_col else ())
                # Schema v31: the model-source word rides the SAME UPDATE
                # (tolerant probe — the column may be absent pre-v31), the
                # router_operator_select pattern.
                model_source_sql = " router_model_source = ?," if has_model_source_col else ""
                model_source_params = (
                    (router_model_source or None,) if has_model_source_col else ())
                # D9/D12: within one hop the row keeps a non-NULL model — a
                # served model (task_telemetry.py served-model) must never be
                # overwritten by the same hop's pin-or-NULL env.
                same_hop = bool(dispatch_id) and (task.get("worker_dispatch_id") or "") == dispatch_id
                stored_model_now = (task.get("worker_model") or "").strip()
                conn.execute(
                    "UPDATE tasks SET worker_resource = ?, worker_dispatch_id = ?,"
                    " worker_cli = ?, worker_model = ?, worker_effort = ?,"
                    " router_decision = ?, router_placement = ?, router_target = ?,"
                    " router_steer = ?, router_steer_by = ?, router_effort_proj = ?,"
                    " router_failovers = ?," + confidence_sql + resume_sql + operator_select_sql + model_source_sql +
                    " updated_at = ? WHERE task_id = ?",
                    (resource, dispatch_id or None, cli or None,
                     stored_model_now if (same_hop and stored_model_now) else (model or None),
                     effort or None, router_decision or None,
                     router_placement or None, router_target or None,
                     router_steer or None, router_steer_by or None,
                     router_effort_proj or None,
                     int(router_failovers) if router_failovers.isdigit() else None,
                     *confidence_params,
                     *resume_params,
                     *operator_select_params,
                     *model_source_params,
                     ts, args.task),
                )

            if kind == "task.progress" and "last_heartbeat_at" in task_columns:
                # Progress is proof of life too (same write transaction).
                conn.execute("UPDATE tasks SET last_heartbeat_at = ? WHERE task_id = ?",
                             (ts, args.task))

            if ref_id is None:
                ref_id = write_event(conn, task, kind, payload, args.summary, ts)
    finally:
        conn.close()

    emit({"task_id": args.task, "kind": kind, "task_state": (
        "running" if kind == "task.progress" else
        "failed" if kind == "task.failed" else
        task["state"]
    ), "ref_id": ref_id})


if __name__ == "__main__":
    main()
