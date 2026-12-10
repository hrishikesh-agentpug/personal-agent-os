#!/usr/bin/env python3
"""Route a voice-inbox task to a conversation topic (the worker-side routing step).

Invoked BY the worker sitting in the configured inbox topic, per the injection
text the app wrote at task creation:

    python "<repo>/projects/voice-inbox/scripts/route_task.py" --task vi-x \\
        --topic <chatId>_<threadId> --reason "<one short plain line — where it
        was sent and why, in words; no internal ids or codes (AI-230, vi-,
        tt-, cr-, WP 1), no file paths, no tool names>"

Deterministic duties only: validate the task and the target topic, move the
task to `routed` with its paired `task.routed` event, append the target-topic
route entry to the shared route queue, and write one decision-trace row (the
explainability feed). With `--create-topic` (the caller judged that no
existing bucket fits) it may also FORM the destination topic first —
see "Route-stage topic formation" below. The script never chats — the bot
drain picks the queue entry up and injects it as a synthetic turn in the
target topic.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import NoReturn, Iterator

import topic_ownership  # noqa: E402  (account-isolation §3.9.6: ONE python twin of the ownership rule)
# pa/scripts holds the helpers both packages share; located from this file so the
# import does not depend on cwd or PYTHONPATH.
sys.path.append(str(Path(__file__).resolve().parents[3] / "pa" / "scripts"))
from dir_lock_refusal import _refused_lock_age_ms  # noqa: E402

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


# ---------------------------------------------------------------------------
# Supersede-unify join (2026-11-12 incident, operator directive: only one
# thing running in any one thread; steer/queue properly followed). One ask
# re-sent 5x in 6 minutes fanned out across TWO conversations — each turn
# made its own join decision from its reply anchor — and the survivors ran in
# parallel for ~an hour. The invariant: a superseding turn joins the
# conversation of the chain it belongs to, so the whole chain of rapid
# re-sends stays in ONE conversation (the landing, not this join, leaves
# only its newest turn dispatchable). Chain linkage at the route-stage join
# = a PRIOR task with the same normalized request_text inside the window
# (verbatim re-sends, the incident's shape). The window is
# PA_ROUTE_SUPERSEDE_UNIFY_WINDOW_S seconds.
# ---------------------------------------------------------------------------
SUPERSEDE_UNIFY_WINDOW_S = 600


def supersede_unify_window_s() -> int:
    raw = os.environ.get("PA_ROUTE_SUPERSEDE_UNIFY_WINDOW_S", "").strip()
    try:
        return int(raw) if raw else SUPERSEDE_UNIFY_WINDOW_S
    except ValueError:
        return SUPERSEDE_UNIFY_WINDOW_S


def _normalize_supersede_text(text: object) -> str:
    return re.sub(r"\s+", " ", str(text or "").strip().casefold())


def _parse_iso_stamp(stamp: object) -> datetime | None:
    try:
        return datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except (AttributeError, ValueError, TypeError):
        return None


def find_supersede_unify_sibling(conn: sqlite3.Connection, tenant_id: str,
                                 task_id: str, request_text: object,
                                 created_at: object) -> dict | None:
    """The newest PRIOR task with the same normalized request_text inside the
    unify window (same tenant) — the chain head this arrival inherits — or
    None. Scans newest-first and stops at the window edge; the newest
    same-text sibling defines the chain, older matches are never consulted."""
    mine = _normalize_supersede_text(request_text)
    if not mine:
        return None
    created = _parse_iso_stamp(created_at)
    if created is None:
        return None
    cutoff = created - timedelta(seconds=supersede_unify_window_s())
    for row in conn.execute(
            "SELECT task_id, request_text, conversation_id, created_at FROM tasks"
            " WHERE tenant_id = ? AND task_id != ? AND created_at <= ?"
            " ORDER BY created_at DESC, task_id DESC LIMIT 200",
            (tenant_id, task_id, created_at)):
        row_created = _parse_iso_stamp(row["created_at"])
        if row_created is None or row_created < cutoff:
            break
        if _normalize_supersede_text(row["request_text"]) == mine:
            return dict(row)
    return None


def resolve_conversation_topic(conn: sqlite3.Connection, tenant_id: str,
                               conversation_id: str, task_id: str) -> tuple[int, int] | None:
    """A join's lineage topic, in the amended fallback order (WP-5, 2026-11-14
    stale-replay incident vi-b54bcd61ec42): (1) the joining task's OWN prior
    routed_to (a task already carrying a placement is not re-placed by the
    join), (2) the conversation ROOT task's routed_to (task_id ==
    conversation_id), else None (the caller's --topic — today's global
    default — stands). The registry is deliberately NOT consulted: the queue
    entry lands on ids, never on the registry (a minted topic whose registry
    write failed must still deliver).

    This REPLACES the previous newest-non-empty-member scan (the
    readConversationTopic shape): in the incident a stale replay parked a
    newer sibling on the global default and the newest-member ordering let
    that poisoned row outrank the root's real routed topic for every later
    join. The ROOT alone is the stable lineage carrier. Mirrored the same
    day in pa's readConversationTopic (voice-inbox-typed-route-action.ts,
    2026-11-14 wave) so both readers share the root-lineage order."""
    for candidate_id in (task_id, conversation_id):
        placed = conn.execute(
            "SELECT routed_to FROM tasks WHERE tenant_id = ? AND task_id = ?"
            " AND routed_to IS NOT NULL AND routed_to != ''",
            (tenant_id, candidate_id)).fetchone()
        if placed is None:
            continue
        chat_str, sep, thread_str = str(placed["routed_to"]).rpartition("_")
        if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
            continue
        return int(chat_str), int(thread_str)
    return None


# Conversation briefing constants (§3.1 of the AI-conversation-context spec,
# 2026-09-10). STEER_MESSAGE_LIMIT is a hand-copy of the bot's
# STEER_MESSAGE_MAX (projects/telegram-bot/src/voice-inbox-steer.ts), pinned
# by test_steer_message_limit_matches_the_bot. The 200-char margin
# below the steer limit was consumed by the pinned surface sentence
# (2026-09-13, feedback long-press); recalibrated to 50 — future template
# growth now fails the python end-to-end steer-limit gate visibly instead of
# being silently absorbed.
CONVERSATION_BRIEFING_MAX = 1200
CONVERSATION_BRIEFING_MIN = 200
CONVERSATION_BRIEFING_FIELD_MAX = 400
STEER_MESSAGE_LIMIT = 4000
ROUTE_TEXT_MAX = int(os.environ.get("PA_ROUTE_TEXT_MAX", "8000"))
# Twin of pwa-thread-adapter.ts PWA_LANE_INPUT_MAX: a lean entry above this is not used by the PWA lane.
PWA_LANE_INPUT_MAX = 4000


def pwa_lean_fits(lean: str) -> bool:
    """True when pwaLeanText (TS) would use this lean entry: its trimmed
    length in UTF-16 code units (JavaScript's String.length, so an emoji
    counts 2) is at most PWA_LANE_INPUT_MAX."""
    return len(lean.strip().encode("utf-16-le")) // 2 <= PWA_LANE_INPUT_MAX
# Reason render cap (WP-B, 2026-11-06): a long routing note (auto-composed reasons
# grow without bound — e.g. mid-task move appends on every move, and retarget
# sentences add more) inflates the rendered base, drops the briefing budget
# below the floor, and the F1 gate refuses the continuation. Clamp the
# RENDERED reason only; stored routing_reason keeps the full text.
REASON_RENDER_MAX = 200
# A plain route entry is a worker prompt injected via the route-queue, never
# a Telegram message — no consumer caps its length (route-queue-drain.ts /
# voice-inbox-bridge.ts verified 2026-11-04); the 2026-11-04 incident
# (vi-7a1b2c3d4e5f) delivered a 604-char voice ask to the worker as 34 chars
# because the old Telegram-derived ceiling left ~74 request chars after the
# ~3400-char template overhead and the 313-char briefing floor. Steer entries
# compose their cold text exactly like a plain continuation (WP-S1, 2026-11-10); the consumers that cap a steer admit its lean_text, so STEER_ROUTE_TEXT_MAX (= STEER_MESSAGE_LIMIT - STEER_PREFIX_RESERVE) bounds the LEAN payload, which build_steer_lean_text always fits.
STEER_PREFIX_RESERVE = 200
STEER_ROUTE_TEXT_MAX = STEER_MESSAGE_LIMIT - STEER_PREFIX_RESERVE
STEER_REQUEST_POINTER = ("(The operator's message is long — read it in full with: "
                         "python \"{repo}/projects/voice-inbox/scripts/task_request.py\" show --task {task_id})")

# Chase-up detector (WP-3, vi-visibility wave 2026-10-15; WP-G8 2026-11-10):
# a status-shaped turn ("status", "any update", …) joins a conversation and
# forces a progress report — it never supersedes-cancels anything (three
# chases once killed three runs: each chase landed and the landing superseded
# the run parked at awaiting_input). The match is EXACT after normalization
# (lowercase, punctuation stripped, whitespace collapsed) OR exact after
# dropping filler words ("Where are we on this now?" == "where are we on
# this") — NEVER substring matching ("update my calendar" must not match).
# Bare "update"/"updates" count only when the text was exactly that ("Update
# now" is an instruction). Normalization applies to BOTH sides, so the
# apostrophe spellings stay honest. Extendable only by editing ALL twins in
# the same commit: the TS twins are src/status-chase.ts and pa
# glance.ts's isStatusChaseText, held together by src/tests/chase-twins.test.ts
# + tests/fixtures/status-chase-cases.json and this file's
# tests/test_status_chase_twins.py.
def _normalize_chase_text(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", "", text.lower())).strip()


def is_status_chase_text(text: str | None) -> bool:
    if not isinstance(text, str) or not text:
        return False
    norm = _normalize_chase_text(text)
    if norm in STATUS_CHASE_PHRASES_NORMALIZED:
        return True
    stripped = re.sub(r"\s+", " ", CHASE_FILLER_RE.sub(" ", norm)).strip()
    return (stripped != "" and stripped not in CHASE_EXACT_ONLY
            and stripped in STATUS_CHASE_PHRASES_NORMALIZED)


# 2026-10-25 feedback-turn contract (vi-c98d2401f334): an unmarked turn that
# reads as operator feedback about the system's own work gets the same
# diagnose-the-cause contract a feedback_about turn does. Conservative by
# design: 'feedback' AND at least one system word, each case-insensitive at
# word boundaries ("give me feedback on my resume" must NOT match). Extendable
# only by editing BOTH twins in the same commit: the TS twin is
# isFeedbackShapedText in src/bridge-writer.ts, pinned word-list-equal by
# sync-twins.test.ts.
FEEDBACK_SHAPE_SYSTEM_WORDS = ("thread", "conversation", "worker", "assistant",
                               "topic", "prompt", "routing")


def is_feedback_shaped_text(text: str | None) -> bool:
    """True when `text` is shaped as operator feedback about the system's own
    work: the word 'feedback' AND any FEEDBACK_SHAPE_SYSTEM_WORDS word, each at
    case-insensitive word boundaries."""
    if not isinstance(text, str) or not text:
        return False
    lower = text.lower()
    if not re.search(r"\bfeedback\b", lower):
        return False
    return any(
        re.search(r"\b" + word + r"\b", lower)
        for word in FEEDBACK_SHAPE_SYSTEM_WORDS)


STATUS_CHASE_PHRASES = (
    "status",
    "status update",
    "any update",
    "any updates",
    "update",
    "updates",
    "progress",
    "progress report",
    "where are we",
    "where are we on this",
    "what is happening",
    "what's happening",
    "whats happening",
    "whats the status",
    "what's the status",
    "is it stuck",
    "is it still running",
    "stuck",
    "still working",
    "still running",
    "still there",
    "you there",
    "hello",
    "how is it going",
    "how's it going",
)
STATUS_CHASE_PHRASES_NORMALIZED = frozenset(
    _normalize_chase_text(phrase) for phrase in STATUS_CHASE_PHRASES)
# WP-G8 (2026-11-10, spec ST-11): filler words a status chase may carry
# without stopping being a chase. The regex SOURCE is byte-identical to
# CHASE_FILLER_RE in src/status-chase.ts and pa glance.ts — keep all three
# aligned (CT3/PT2 pin it).
CHASE_FILLER_RE = re.compile(r"\b(?:by the way|right now|now|btw|then|again|currently|please|so|ok|okay|hey|just)\b")
CHASE_EXACT_ONLY = ("update", "updates")
STATUS_CHASE_FRAMING = ("The operator asks for a progress update — reply with a short "
                        "plain-language status of the running work; do not restart or "
                        "cancel it, and keep any question you asked the operator open. ")

# The brain carry (phase-B spec §2.2) — python twin of pa brain.ts parseBrainCarry.
# Phase C: optional "rung": 2 marks a backup-judge (rung 2) decision; it serializes last.
CARRY_KEYS = ("v", "tier", "score", "chain", "hops", "confidence", "effort_proj", "rung")
CARRY_TIERS = ("quick_lookup", "standard", "deep_reasoning", "rich_toolchain")
# fullmatch, NOT match: python's `$` also matches just before a trailing "\n", so
# `.match()` would accept "wb\n" while the TS twin's /^[A-Za-z0-9._-]{1,64}$/ (no
# `m` flag) rejects it. The twins must accept exactly the same shape.
CARRY_WORKER_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
BRAIN_CARRY_MAX_CHARS = 2000
BRIEFING_TRIM_MARKER = " [trimmed]"


def render_reason(reason: str) -> str:
    """Clamp the RENDERED reason to REASON_RENDER_MAX at a word boundary with
    the trim marker. Render-only — never mutates what callers store (the
    ledger's routing_reason, the decision trace, and the route-queue payload
    reason all keep the FULL reason)."""
    if len(reason) <= REASON_RENDER_MAX:
        return reason
    # Truncate at word boundary to fit cap after appending the trim marker
    keep = REASON_RENDER_MAX - len(BRIEFING_TRIM_MARKER)
    if keep <= 0:
        return BRIEFING_TRIM_MARKER
    clamped = reason[:keep].rstrip()
    cut = clamped.rfind(" ")
    if cut > 0:
        clamped = clamped[:cut]
    return clamped + BRIEFING_TRIM_MARKER


# --- WP-7 role-conditional injection slots (member-tenant leak fence) --------
# The template's three formerly-static operator-wording strings are slot-ized
# so a member-class task renders role-consistent wording while an OPERATOR
# render stays byte-identical to HEAD (every operator slot value reproduces
# the pre-WP-7 bytes exactly). TS twin: the matching consts + the
# role-conditional resolver in src/bridge-writer.ts (sync-twins pins the frame
# copy and both renders byte-equal).

OPERATOR_SUMMARY_AUDIENCE = "operator"
MEMBER_SUMMARY_AUDIENCE = "requester"

OPERATOR_PAGING_CLAUSE = "page via pa ping only if the operator must act"
# The operator clause tells the worker to page (pa ping) — inside a member
# prompt that CONTRADICTS the frame's paging prohibition (§3.2 A1/A8), so the
# member clause removes the page instruction entirely.
MEMBER_PAGING_CLAUSE = (
    "never page — anything you need from the person goes through the task "
    "input question action"
)

OPERATOR_NEXT_PARENTHETICAL = (
    "operator's next step only; omitted when nothing runnable by operator"
)
MEMBER_NEXT_PARENTHETICAL = (
    "requester's next step only; omitted when nothing runnable by requester"
)

# PINNED COPY (spec §3.2 A1, member-tenant leak fence wave 2026-11-18): the
# member requester frame — PLAIN PROSE, {tenant_id} interpolated at render
# time. The value carries its own trailing blank line; the {requester_frame}
# slot is the FIRST thing in TARGET_INJECTION_TEMPLATE, immediately before
# {request_text}, so an empty operator value renders byte-identical to HEAD.
MEMBER_REQUESTER_FRAME = (
    "This request comes from a family member's account (tenant {tenant_id}), "
    "not the operator. "
    "\"My\", \"me\" and \"you\" in the request mean the requester, never the "
    "operator. "
    "The operator's personal state is out of bounds for this request: their "
    "profile, memory, reminders, open promises and condition-resume items, "
    "and open cards in other tenants — do not read them and do not answer "
    "from them. "
    "When you query the assistant's database, filter every tasks/input_requests "
    "query by tenant_id = '{tenant_id}'. "
    "Questions, choices and anything you need from the person go through the "
    "task input question action — never through the operator's channels or "
    "pa ping."
    "\n\n"
)

# PINNED COPY (spec §3.2): the member standing work order — the {work_contract}
# slot's member arm. Ends in ONE trailing space (same convention as
# ORIGINAL_WORK_CONTRACT; the slot renders verbatim, never with a second
# appended space).
MEMBER_WORK_CONTRACT = (
    "Execute exactly the requester's request text — it is the task. "
    "\"My\", \"me\" and \"you\" in it refer to the requester, never the "
    "operator. "
)


def tenant_role_for(conn, tenant_id: str | None) -> str:
    """WP-7 fail-closed role read against an OPEN ledger handle: SELECT
    tenants.role; a missing row, missing table, or any sqlite fault reads
    'member' — the inverse failure is a leak. 'operator' only on an explicit
    role='operator' row. TS twins: src/ledger.ts tenantRole (vi) and
    pa/src/lib/voice-inbox-ledger.ts tenantRole (WP-2's pa-side seam) — the
    same fail-closed contract in all three packages."""
    try:
        row = conn.execute(
            "SELECT role FROM tenants WHERE tenant_id = ?", (tenant_id or "",)
        ).fetchone()
    except sqlite3.Error:
        return "member"
    if row is None:
        return "member"
    role = row["role"] if isinstance(row, sqlite3.Row) else row[0]
    return "operator" if role == "operator" else "member"


# PINNED COPIES (member-injection fix, 2026-11-23): the two operator-only
# command teachings of the injection, slot-ized so a MEMBER is never taught a
# command its guard refuses (self-reroute is refused for members; every `pa`
# command is denied). Operator values are HEAD's exact sentences.
# OPERATOR_SELF_REROUTE_CLAUSE carries `{repo}`/`{task_id}` placeholders that
# the template's .format() expands (see _InjectionTemplate) — twin of
# bridge-writer.ts OPERATOR_SELF_REROUTE_CLAUSE (sync-twins pinned).
OPERATOR_SELF_REROUTE_CLAUSE = (
    "Choose the topic autonomously — never ask which (torn: the closest "
    "match; state the reason); if it proves wrong mid-task, move it "
    "silently: "
    "python \"{repo}/projects/voice-inbox/scripts/route_task.py\" --task {task_id} "
    "--topic <chatId>_<threadId> --reason \"<one short plain line — where it "
    "was sent and why, in words; no internal ids or codes (AI-230, vi-, "
    "tt-, cr-, WP 1), no file paths, no tool names>\" --self-reroute — "
    "never ask in chat; further turns "
    "land in the new topic. "
)
MEMBER_SELF_REROUTE_CLAUSE = (
    "Answer the request where it is; this account's requests stay in its own "
    "inbox. "
)
OPERATOR_AUTH_CLAUSE = (
    "If a tool needs authorization (URL, code, key, password, or an "
    "unanswerable yes/no): pa auth request with the shape, pa auth wait, "
    "then re-run non-interactively — never stall or ask in chat. "
)
MEMBER_AUTH_CLAUSE = (
    "If something needs a sign-in, password or code you don't have, ask the "
    "person with the task input question action; never stall. "
)


def injection_slots_for_role(role: str, tenant_id: str) -> dict:
    """The {requester_frame}/{summary_audience}/{paging_clause}/
    {next_parenthetical}/{auth_clause}/{self_reroute_clause} slot values for one role. Operator values reproduce
    HEAD's bytes exactly; callers spread these into TARGET_INJECTION_TEMPLATE
    .format() alongside the other kwargs."""
    if role == "member":
        return {
            "requester_frame": MEMBER_REQUESTER_FRAME.format(tenant_id=tenant_id or ""),
            "summary_audience": MEMBER_SUMMARY_AUDIENCE,
            "paging_clause": MEMBER_PAGING_CLAUSE,
            "next_parenthetical": MEMBER_NEXT_PARENTHETICAL,
            "auth_clause": MEMBER_AUTH_CLAUSE,
            "self_reroute_clause": MEMBER_SELF_REROUTE_CLAUSE,
        }
    return {
        "requester_frame": "",
        "summary_audience": OPERATOR_SUMMARY_AUDIENCE,
        "paging_clause": OPERATOR_PAGING_CLAUSE,
        "next_parenthetical": OPERATOR_NEXT_PARENTHETICAL,
        "auth_clause": OPERATOR_AUTH_CLAUSE,
        "self_reroute_clause": OPERATOR_SELF_REROUTE_CLAUSE,
    }


# The target-topic injection text, verbatim from the route-queue contract in
# the 2026-09-05 build spec; the sync test transcribes it independently and
# asserts the rendered entry byte-for-byte. `<repo>` resolves at runtime.
# WP-7: the role-conditional slots ride through — {requester_frame} first,
# immediately before {request_text}; the three former static strings slot-ized
# (operator values byte-identical).
TARGET_INJECTION_TEMPLATE = (
    "{requester_frame}{request_text}. {briefing}{notes_digest}{framing}{attachments}{device_segment}[Voice task {task_id} routed from inbox — reason: {reason}] This task arrives from the voice-inbox app — our own PWA (long-press "
    "menus, custom sheets, inline widgets); design UI answers for that "
    "surface, not Telegram's Bot-API constraints. "
    "{work_contract}"
    "Run first: python \"{repo}/projects/voice-inbox/scripts/task_telemetry.py\" "
    "start --task {task_id}. "
    "Operator input (secret, choice, confirm/yes-no, file, Google consent) "
    "uses python \"{repo}/projects/voice-inbox/scripts/task_input.py\" "
    "create --help — a typed widget, never chat text or HTML. "
    "{auth_clause}"
    "{self_reroute_clause}"
    "Emit progress via task_telemetry.py while you work — a plain update "
    "whenever a chunk of the work lands, at least every few minutes on a "
    "long task (plan:/build:/verify: optional, else plain Running); finish with "
    "python \"{repo}/projects/voice-inbox/scripts/task_complete.py\" "
    "--task {task_id} --summary \"<the complete answer>\". "
    "The summary is what the {summary_audience} reads: every substantive "
    "detail, no trimming; strip only technical narration (tool names, paths, "
    "commands). "
    "Also pass --short \"<the verdict, not the reasoning>\" — one or two plain "
    "sentences for a non-technical reader, in the product's own terms; never "
    "a truncated start, never capped. "
    "Never narrate internal housekeeping (brain upkeep, claims, gates, "
    "telemetry) — do it silently; {paging_clause}. "
    "Format richly (the card renders markdown): blank lines between points, "
    "### headings, **bold**, - or 1) lists, |---| pipe tables, code fences, "
    "bare links, or a --structured call action for a phone number. "
    "A long --summary with only paragraphs and no markdown marker is refused "
    "at close — plain language is about jargon, not about refusing bullets. "
    "Never hard-code colours in HTML. "
    "Keep the conversation's three summary lines current (whole "
    "conversation, not just this turn): the title names its overall subject "
    "and moves ONLY when the whole conversation genuinely does — never "
    "because the latest ask is new; the recap names that subject and where "
    "things stand now; when unsure, resend the stored lines. Pass --title "
    "(short noun phrase, ≤60 chars, never request transcription), --recap "
    "(1-2 plain sentences on overall status) and --next ({next_parenthetical}) "
    "to task_complete.py, "
    "and the same three flags to task_input.py create whenever you ask a "
    "question. "
    "Phrase --prompt and choice labels in plain language — no ids, tool names, paths, or technical terms. "
    "Pass --suggest \"<plain follow-up>\" (0..4, ≤40 chars each, plain "
    "words only; non-plain dropped); omit when nothing natural follows. "
    "For comparison/listing/guide/form-set/summary answers, pass "
    "--structured <json> (task_complete.py --help). "
)


class _InjectionTemplate(str):
    """TARGET_INJECTION_TEMPLATE's type: `.format()` first expands the
    `{repo}`/`{task_id}` placeholders INSIDE the {self_reroute_clause} slot value
    (a slot value is never re-formatted by str.format itself), then formats the
    template as usual. Every caller keeps spreading injection_slots_for_role(...)
    into `.format(...)` unchanged. A slot absent from kwargs is left alone, so
    the KeyError-on-missing-slot contract is preserved. The one exception is
    `notes_digest`: it defaults to "" so every caller that predates the
    conversation-notes digest renders byte-identically."""

    def format(self, *args, **kwargs):  # type: ignore[override]
        kwargs.setdefault("notes_digest", "")
        clause = kwargs.get("self_reroute_clause")
        if isinstance(clause, str) and "repo" in kwargs and "task_id" in kwargs:
            # ONE pass: an inserted value is never rescanned for the other
            # placeholder (a repo path holding a literal "{task_id}" stays).
            subs = {"{repo}": str(kwargs["repo"]), "{task_id}": str(kwargs["task_id"])}
            kwargs["self_reroute_clause"] = re.sub(
                r"\{repo\}|\{task_id\}", lambda m: subs[m.group(0)], clause)
        return str.format(self, *args, **kwargs)


TARGET_INJECTION_TEMPLATE = _InjectionTemplate(TARGET_INJECTION_TEMPLATE)


# --- Attachments segment (task attachments, 2026-09-13) ----------------------
# Twin of src/bridge-writer.ts buildAttachmentsSegment / ATTACHMENTS_SEGMENT_
# SUFFIX; pinned byte-equal by src/tests/sync-twins.test.ts (shared suffix
# literal + golden render) and tests/test_worker_scripts.py (golden render).
ATTACHMENTS_SEGMENT_SUFFIX = (
    " Open them from disk when the task needs them; audio or video attachments "
    "can be transcribed with transcribe_voice.py. "
)

# Member arm (member-injection fix, 2026-11-23): transcribe_voice.py is not on
# the member script allowlist, so a member is never taught it. Twin of
# bridge-writer.ts MEMBER_ATTACHMENTS_SEGMENT_SUFFIX.
MEMBER_ATTACHMENTS_SEGMENT_SUFFIX = (
    " Open them from disk when the task needs them; if a voice note needs "
    "transcribing and you can't, ask the person what it says. "
)

ATTACHMENTS_DIR_CAP = 10


def build_attachments_segment(paths: list[str], role: str = "operator") -> str:
    """The ONE canonical attachments segment. '' when there are no paths, so
    every existing pinned byte stays unchanged for attachment-less tasks.
    `role` picks the suffix; absent/operator = HEAD's bytes."""
    if not paths:
        return ""
    suffix = MEMBER_ATTACHMENTS_SEGMENT_SUFFIX if role == "member" else ATTACHMENTS_SEGMENT_SUFFIX
    return f"Attachments ({len(paths)}): {'; '.join(paths)}." + suffix


def task_attachment_paths(files_dir: str) -> list[str]:
    """Eligible attachment paths for one task's files dir — everything except
    the voice recording (audio.*), tmp-* partials and the system-written
    transcribe-attempts.jsonl diagnostic (not an operator attachment; listing it
    starves the conversation briefing of injection-text budget), sorted by name,
    absolute forward-slashed. [] when the dir is missing/unreadable. Logic twin of
    taskAttachmentPaths in src/routes.ts (not byte-pinned)."""
    if not os.path.isdir(files_dir):
        return []
    out: list[str] = []
    for name in sorted(os.listdir(files_dir)):
        if name.startswith("tmp-") or re.match(r"^audio\.", name, re.IGNORECASE):
            continue
        if name.lower() == "transcribe-attempts.jsonl":
            continue
        full = os.path.join(files_dir, name)
        if not os.path.isfile(full):
            continue
        out.append(full.replace("\\", "/"))
    return out


def attachments_display_paths(files_dir: str) -> list[str]:
    """The dir listing as a display list for the injection-text segment:
    capped at ATTACHMENTS_DIR_CAP paths with a trailing '… and <k> more in
    <dir>' element when the dir holds more (defensive — the API caps at 10).
    Logic twin of attachmentsDisplayPaths in src/routes.ts."""
    all_paths = task_attachment_paths(files_dir)
    if len(all_paths) <= ATTACHMENTS_DIR_CAP:
        return all_paths
    more = f"… and {len(all_paths) - ATTACHMENTS_DIR_CAP} more in {files_dir.replace(chr(92), '/')}"
    return all_paths[:ATTACHMENTS_DIR_CAP] + [more]


def build_device_segment(device_os, device_install, device_timezone, device_locale,
                         role: str = "operator"):
    """Python twin of bridge-writer.ts buildDeviceSegment (schema v19,
    2026-09-30). Rendered into TARGET_INJECTION_TEMPLATE immediately before
    the pinned "This task arrives from the voice-inbox app" sentence. ''
    when every field is absent, so existing pinned bytes stay unchanged.
    WP-7 (member-tenant leak fence): a member-class task's segment says "the
    requester's device" — a member prompt must never frame the requester as
    the operator (spec §3.2 A1)."""
    parts = []
    if device_os:
        parts.append(device_os)
    if device_install == "app":
        parts.append("the installed app (not the browser)")
    elif device_install == "browser":
        parts.append("the browser (not an installed app)")
    if device_timezone:
        parts.append(f"timezone {device_timezone}")
    if device_locale:
        parts.append(f"locale {device_locale}")
    if not parts:
        return ""
    prefix = ("Asked from the requester's device: " if role == "member"
              else "Asked from the operator's device: ")
    return prefix + ", ".join(parts) + ". "


# G2 (WP8, 2026-10-21): a resumed session may never have received the cold-start
# protocol, so the lean payload carries the close protocol for THIS task id —
# telemetry start, then task_complete under the same summary/short contract.
# 2026-11-26 (vi-39e193f4c0a8): the suffix now also REQUIRES interim progress
# updates while the worker runs — a start-only run left the app's progress bar
# frozen for the whole turn.
# The constant is the byte-twin of bridge-writer.ts LEAN_PROTOCOL_SUFFIX
# (sync-twins.test.ts pins the two literals equal); `{repo}`/`{task_id}` are
# formatted/ substituted identically on both sides.
LEAN_PROTOCOL_SUFFIX = (
    "Same voice-task protocol as before, for this task id: run "
    "python \"{repo}/projects/voice-inbox/scripts/task_telemetry.py\" start --task {task_id} "
    "first, post a plain progress update at least every few minutes while you work "
    "(python \"{repo}/projects/voice-inbox/scripts/task_telemetry.py\" progress --task {task_id} "
    "--step \"<what just landed, in plain words>\"), and finish with "
    "python \"{repo}/projects/voice-inbox/scripts/task_complete.py\" --task {task_id} "
    "under the same --summary/--short contract.")


def build_lean_entry_text(task_id: str, request_text: str, repo: str,
                          attachments: str = "",
                          device_segment: str = "",
                          framing: str = "",
                          notes_digest: str = "") -> str:
    """The clean, non-bloated prompt payload for resumed turns (WP-1,
    unified-lean-resumes-briefs, 2026-10-21; G2 2026-10-21): task header +
    user request + turn-specific attachments + device segment, closing with
    the protocol suffix that names THIS task id. Python twin of
    bridge-writer.ts buildLeanEntryText — sync-twins.test.ts pins the two
    byte-identical via the shared suffix template + golden vectors. `repo` is
    the same repo root TARGET_INJECTION_TEMPLATE gets (repo_root()).
    `attachments` and `device_segment` arrive as already-rendered segment
    strings (the output of build_attachments_segment/build_device_segment);
    `framing` is the raw framing word (pre-suffix-space), matching the TS
    input.framing seam so trailing whitespace handling is identical."""
    framing_part = f"{framing} " if framing else ""
    return (f"[Voice task {task_id}] {request_text}. {framing_part}{attachments}{device_segment}{notes_digest}"
            + LEAN_PROTOCOL_SUFFIX.format(repo=repo, task_id=task_id)).rstrip()


def build_steer_lean_text(task_id: str, request_text: str, repo: str,
                          attachments: str = "",
                          device_segment: str = "",
                          framing: str = "") -> str:
    """WP-S1 (2026-11-10): a steer entry's lean payload, always admissible.
    Every consumer that caps a steer (the bot thread lane and the pwa thread
    steer, both through queueThreadInput 1..4000) measures prefix + lean, so
    the lean is held to STEER_ROUTE_TEXT_MAX (the longest prefix fits in
    STEER_PREFIX_RESERVE). First fit wins: the whole request; the request cut
    at a word boundary plus the task_request.py pointer; the pointer alone;
    the pointer without attachments. A blank request is replaced by the
    pointer, so a lean never carries an empty ask (S8)."""
    cap = STEER_ROUTE_TEXT_MAX
    pointer = STEER_REQUEST_POINTER.format(repo=repo, task_id=task_id)

    def lean(req: str, att: str) -> str:
        return build_lean_entry_text(task_id, req, repo, attachments=att,
                                     device_segment=device_segment, framing=framing)

    if not (request_text or "").strip():
        request_text = pointer
    text = lean(request_text, attachments)
    if len(text) <= cap:
        return text
    keep = cap - (len(text) - len(request_text)) - len(pointer) - 1
    if keep >= 1:
        clamped = request_text[:keep].rstrip()
        cut = clamped.rfind(" ")
        if cut > 0:
            clamped = clamped[:cut]
        text = lean(clamped + " " + pointer, attachments)
        if len(text) <= cap:
            return text
    text = lean(pointer, attachments)
    if len(text) <= cap:
        return text
    return lean(pointer, "")


def conversation_ran_in_topic(conn, tenant_id: str, conversation_id: str,
                              task_id: str, key: str) -> bool:
    """G1 (WP8, 2026-10-21): True when ANOTHER task of this conversation was
    already routed to `key` AND reached a worker. A Telegram topic has ONE
    session across all conversations, so a continuation into a topic this
    conversation never ran in would resume a session that never saw it — and
    the lean payload drops the briefing. Only when this conversation already
    ran in the target topic may a non-steer entry carry `lean_text`. Queued
    or cancelled-before-run tasks (state 'routed', 'received', etc.) never
    reached the topic session, so they are excluded by the state filter.
    `task_id` is excluded because the entry's own route write has already
    stamped `routed_to` by the time this is read; empty/NULL conversation ids
    never match."""
    if not conversation_id:
        return False
    return conn.execute(
        "SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ?"
        " AND task_id != ? AND routed_to = ?"
        " AND state IN ('running', 'awaiting_input', 'done', 'failed')"
        " LIMIT 1",
        (tenant_id, conversation_id, task_id, key),
    ).fetchone() is not None


# --- Conversation briefing (§3.2, python twin of conversation-briefing.ts) ---
# FROZEN: implements the same field rendering as the TS golden implementation,
# verbatim. `tests/test_worker_scripts.py` pins the two byte-identical via
# GOLDEN_BRIEFING/EXPECTED_TARGET_TEXT.

def _render_briefing_field(raw: str | None) -> str:
    """Collapse whitespace, trim, neutralise the `[Voice task ` / `[Voice inbox
    task ` bracket shape (so a briefing never injects spurious ids into
    taskIdsInText), then clamp at CONVERSATION_BRIEFING_FIELD_MAX with
    BRIEFING_TRIM_MARKER. None/empty renders ''."""
    if raw is None:
        return ""
    value = re.sub(r"\s+", " ", raw).strip()
    if not value:
        return ""
    value = value.replace("[Voice task ", "(voice task ").replace(
        "[Voice inbox task ", "(voice inbox task ")
    if len(value) > CONVERSATION_BRIEFING_FIELD_MAX:
        value = value[:CONVERSATION_BRIEFING_FIELD_MAX] + BRIEFING_TRIM_MARKER
    return value


def _sql_prompt_literal(value: str) -> str:
    """SQLite single-quote literal convention for values embedded into the
    PROMPT's runnable query strings (the worker runs the line through the
    sqlite3 CLI — there is no parameter binding on that path, so the value
    must be escaped as a SQL literal before interpolation, never raw-f-string
    interpolated). A tenant id that survived this escaping cannot break out of
    the surrounding single quotes. The operator line is byte-frozen HEAD and
    keeps its verbatim interpolation."""
    return value.replace("'", "''")


def _briefing_lookup_line(conversation_id: str, ledger_path: str,
                          role: str = "operator", tenant_id: str = "") -> str:
    """The single lookup line replacing the old per-turn dump: a runnable
    sqlite3 query against the ledger, not the prior turns inlined. Workers
    already run direct sqlite3 queries against this exact ledger file in
    production, so this hands over a proven retrieval path instead of a dead
    bare id. WP-7 (member-tenant leak fence, §3.2 A2): a member-class
    briefing's lookup query itself carries the tenant filter (her lookup line
    cannot return other tenants' rows) plus the filter teaching sentence
    mirroring the frame's hard rule (§3.2 A4). The tenant id goes through
    _sql_prompt_literal (SQLite single-quote escaping) before interpolation —
    never a raw f-string. TS twin: lookupLine in
    src/conversation-briefing.ts — edit both in one commit."""
    if role == "member" and tenant_id:
        tid = _sql_prompt_literal(tenant_id)
        return (
            f'Full turn-by-turn record: sqlite3 "{ledger_path}" "SELECT created_at, request_text, '
            f"result_summary FROM tasks WHERE conversation_id = '{conversation_id}' "
            f"AND tenant_id = '{tid}' ORDER BY created_at ASC\". "
            f"Filter every tasks/input_requests query by tenant_id = '{tid}'.\n"
        )
    return (
        f'Full turn-by-turn record: sqlite3 "{ledger_path}" "SELECT created_at, request_text, '
        f"result_summary FROM tasks WHERE conversation_id = '{conversation_id}' ORDER BY created_at ASC\".\n"
    )


_DROP_PRIORITY = {"cancelled": 3, "recap": 2, "next": 1, "title": 0}
# The head/foot shapes both the builder and conversation_briefing_floor
# render — one copy each so the floor can never drift from what the builder
# actually needs (WP-2 delta 2026-10-15: a budget between CONVERSATION_
# BRIEFING_MIN and the builder's real minimum passes the >= MIN gate yet the
# builder returns '' and the briefing is dropped anyway).
_BRIEFING_HEAD = "Conversation so far ({conversation_id}): {n} earlier turn(s), oldest first.\n"
_BRIEFING_FOOT_FULL = "End of the conversation record. Do not restate what is already recorded above — state only what is new or changed.\n"
_BRIEFING_FOOT_SHORT = "End of the conversation record.\n"
# can-fail seam: flip True only for the mutation run (2026-10-24 cancel-continuity WP2)
WP2_CANFAIL_NEUTER = False


def carries_own_briefing_head(text: str, conversation_id: str) -> bool:
    """WP3 (2026-10-19 context-block wave): the F1 presence predicate — the
    FULL briefing head line for THIS conversation, including its trailing
    newline, scanned over the composed TEXT:

        Conversation so far \\({conversation_id}\\): \\d+ earlier turn\\(s\\), oldest first\\.\\n

    Never the bare `Conversation so far (` literal: an operator request merely
    QUOTING that literal (wrong or no id, or a wrong turn-count shape) used to
    satisfy the continuation gate and ship a contextless continuation (WP2
    verifier finding 1). NOTE (spec deviation, WP3 report): the WP3 brief
    specified a line-start anchor, but the producer renders the block INLINE
    after `] {request_text}. ` in TARGET_INJECTION_TEMPLATE (never at a line
    start) — a `^` anchor would refuse every REAL continuation, so the anchor
    is relaxed to the full head line + its trailing newline; the quoted
    literal, foreign-id and wrong-shape spoof classes are all still absent.
    The head template itself is `_BRIEFING_HEAD` (private to the producers);
    the twin TS scanners are `carriesOwnBriefingHead` in
    pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts (×2 gates) and
    pa/src/lib/route-queue-drain.ts (released-steer arm) — move all together."""
    pattern = re.compile(
        r"Conversation so far \(" + re.escape(conversation_id)
        + r"\): \d+ earlier turn\(s\), oldest first\.\n"
    )
    return pattern.search(text) is not None


# Async-work visibility (2026-10-28): no origin is excluded from the
# briefing. The retired `orchestration` origin (the dedicated turn a detached
# free stack waterfall run was launched with, retired the same day) would
# have been downstream of a human trigger anyway, and a HISTORIC row carrying
# it still counts: the briefing count is what tells the next worker how many
# turns the lookup line's record holds. TS twin: `buildConversationBriefing`
# in src/conversation-briefing.ts (one rule, two languages — edit both in one
# commit).


def conversation_briefing_floor(conversation_id: str, ledger_path_str: str,
                                role: str = "operator", tenant_id: str = "") -> int:
    """The smallest briefing build_conversation_briefing can return for a
    conversation with at least one prior turn: the head line (n=1) + the
    lookup line + the short foot, every optional field dropped. A budget
    below this renders ''. build_route_base's clamp reserve keys on this
    floor (via the caller's real conversation id and ledger path), so the
    budget guarantee it sells is one the builder can honour. WP-7: the role
    flows through — a member lookup line is longer, and a floor that ignored
    it would pass budgets the builder then drops (the WP-2 floor-drift
    lesson)."""
    return (len(_BRIEFING_HEAD.format(conversation_id=conversation_id, n=1))
            + len(_briefing_lookup_line(conversation_id, ledger_path_str,
                                        role=role, tenant_id=tenant_id))
            + len(_BRIEFING_FOOT_SHORT))


# 2026-10-25 feedback-turn contract (vi-c98d2401f334): the {work_contract}
# template slot — the standing execution order for ordinary turns — swaps to
# this diagnose-only contract on every feedback turn (feedback_about set, or
# the unmarked feedback shape above). The contract also rides inside the
# {framing} segment so the lean entry carries it via the existing framing
# seam. Both constants end in ONE trailing space — the slot renders verbatim,
# never with a second appended space. TS twin: FEEDBACK_TURN_CONTRACT in
# src/bridge-writer.ts, pinned byte-equal by sync-twins.test.ts.
FEEDBACK_TURN_CONTRACT = (
    "This turn is operator feedback — a problem report about how earlier work went, "
    "not a work order for that work. Diagnose the problem the feedback highlights: "
    "read the turns and run evidence of the conversation or thread it points at, "
    "find the root cause, instead of doing or redoing that conversation's work. "
    "Fix the cause at the level where the cause lives: a cause inside that "
    "conversation's own output is fixed in that conversation; a platform- or "
    "infrastructure-level cause is fixed at the platform level (code, prompts, "
    "routing, config). The deliverable is the diagnosis and the root-cause fix, "
    "reported plainly; only do the underlying task itself if the feedback "
    "explicitly asks for that too. "
)

# Conversation forks (voice-inbox schema v30, 2026-12-07): the {framing} segment
# of a fork's FIRST turn. A fork is a NORMAL work order whose parent
# conversation is shared history — never a problem report — so the
# {work_contract} slot keeps the standing order and only this segment is
# added. Ends in ONE trailing space. TS twin: FORK_TURN_CONTRACT in
# src/bridge-writer.ts, pinned byte-equal by sync-twins.test.ts.
FORK_TURN_CONTRACT = (
    "This conversation is a fork the operator opened from an earlier conversation. "
    "That conversation's record is shared history: treat what it already settled "
    "as settled, do not redo that work or re-ask what it already answers, and "
    "execute the operator's request as a normal work order. "
)


def build_fork_framing(from_id: str, title: str | None,
                       lookup_line: str = "") -> str:
    """Python twin of bridge-writer.ts buildForkFraming (title sanitize is the
    feedback framing's). `lookup_line`, when given (the self-reroute hand-off,
    whose entry carries no parent briefing), is folded INTO the parenthetical
    so the receiving worker can still read the parent's full record."""
    clean = ""
    if title is not None:
        clean = re.sub(r"\s+", " ", title).strip().replace('"', "'")[:TITLE_MAX]
    base = (f'(this conversation was forked by the operator from voice-inbox '
            f'conversation {from_id}, "{clean}")'
            if clean else
            f"(this conversation was forked by the operator from voice-inbox conversation {from_id})")
    lookup = (lookup_line or "").strip()
    if not lookup:
        return base
    return base[:-1] + "; that conversation's record: " + lookup + ")"


def forked_from_of(conn, task) -> str:
    """The fork lineage of the conversation this task heads — '' unless this
    task IS the root of a fork conversation (task_id == conversation_id). A
    later turn of a fork is an ordinary turn: its own conversation's briefing,
    no fork framing. Fail-open: a ledger older than schema v30 has no such
    column and reads '' (never a crash)."""
    if task["task_id"] != task["conversation_id"]:
        return ""
    try:
        row = conn.execute(
            "SELECT forked_from FROM conversation_meta"
            " WHERE conversation_id = ? AND tenant_id = ?",
            (task["conversation_id"], task["tenant_id"])).fetchone()
    except sqlite3.Error:
        return ""
    if row is None:
        return ""
    value = row[0]
    return value if isinstance(value, str) else ""


def fork_parent_title(conn, tenant_id: str, from_id: str) -> str | None:
    """conversation_meta.title of the fork's parent (None when absent)."""
    try:
        row = conn.execute(
            "SELECT title FROM conversation_meta"
            " WHERE conversation_id = ? AND tenant_id = ?",
            (from_id, tenant_id)).fetchone()
    except sqlite3.Error:
        return None
    return row[0] if row is not None else None


ORIGINAL_WORK_CONTRACT = (
    "Execute exactly the operator's request text — it is the task. The lane briefing and conversation history are context only: never substitute them for the ask, and when the ask references earlier work, investigate that work first instead of redoing it. "
)


def work_contract_for_framing(framing: str | None, role: str = "operator") -> str:
    """The {work_contract} slot value: feedback turns render
    FEEDBACK_TURN_CONTRACT, every other turn renders the pre-change standing
    order byte-identically — except a member-class task (WP-7, spec §3.2),
    whose standing order is MEMBER_WORK_CONTRACT (the requester, never the
    operator). Derived FROM the framing segment — both feedback framings end
    in the contract (the trailing space is inside the constant), so callers
    that compose framing once cannot render a mismatched pair."""
    if framing and framing.endswith(FEEDBACK_TURN_CONTRACT):
        return FEEDBACK_TURN_CONTRACT
    if role == "member":
        return MEMBER_WORK_CONTRACT
    return ORIGINAL_WORK_CONTRACT


def route_text_max_for_framing(framing: str | None,
                                max_text: int = ROUTE_TEXT_MAX) -> int:
    """The briefing-budget ceiling for a render whose {framing} is `framing`.
    A feedback turn's two contract copies (framing segment + work_contract
    slot) earn back their own bytes so its briefing budget stays exactly what
    the pre-contract render had — otherwise the bigger base drops the briefing
    under the floor and the F1 gate refuses every feedback route (the
    route-queue entry is a worker prompt, not a Telegram message; only steer
    entries hit the consumer's hard STEER_MESSAGE_LIMIT)."""
    if framing and framing.endswith(FORK_TURN_CONTRACT):
        # The fork contract appears once (framing only) and earns back its own
        # bytes, so the parent briefing keeps its budget.
        return max_text + len(FORK_TURN_CONTRACT)
    if framing and framing.endswith(FEEDBACK_TURN_CONTRACT):
        return (max_text + 2 * len(FEEDBACK_TURN_CONTRACT)
                - len(ORIGINAL_WORK_CONTRACT))
    if framing and framing.endswith(STATUS_CHASE_FRAMING):
        # The chase sentence earns its own bytes by the same rule: it is
        # additive framing in a worker prompt, and its 184 chars otherwise eat
        # the briefing budget below the floor on every chase continuation
        # (observed 2026-11-03: the anti-anchoring + live-lines template
        # growth left plain-route chase renders ~45 chars under the floor on
        # production-path lengths). Plain-route entries are worker prompts —
        # only steer entries hit the consumer's hard STEER_MESSAGE_LIMIT.
        return max_text + len(STATUS_CHASE_FRAMING)
    return max_text


# build_route_base's fallback floor for callers that do not pass a
# conversation id / ledger path (the pre-delta pinned signature): computed
# from the production conversation-id shape (vi- + 12 hex) against this
# machine's ledger path. Call sites pass the real values, which makes the
# reserve exact.
CONVERSATION_BRIEFING_MIN_FIT = conversation_briefing_floor(
    "vi-" + "0" * 12, ledger_path().replace("\\", "/"))


def _task_has_glance_completed(conn, task_id: str) -> bool:
    """Check if a task was marked as glance-completed (glance: true in
    task.completed event payload). Returns False if no such event exists."""
    try:
        row = conn.execute(
            "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed'",
            (task_id,)).fetchone()
        if row is None:
            return False
        payload = json.loads(row[0])
        return payload.get("glance") is True
    except (json.JSONDecodeError, TypeError):
        return False

def build_conversation_briefing(conn, tenant_id: str, conversation_id: str,
                                 exclude_task_id: str, ledger_path_str: str,
                                 max_chars: int, role: str = "operator") -> str:
    """Build the bounded conversation briefing (§3.2 format, implemented
    verbatim). Returns '' when the conversation has no prior turns, when
    max_chars cannot fit even the head + lookup line + foot, or when the
    assembled result would exceed max_chars (the terminating guard — this
    function NEVER returns a string longer than max_chars).

    When the full briefing exceeds max_chars, optional metadata fields
    (Where it stands, Next, Title) and the cancelled-predecessor line are
    progressively dropped lowest-survival-priority first (tie-break: longest),
    so Title (priority 0) falls before Where it stands (priority 2) and the
    cancelled line (priority 3) — carrying the cancelled turn's request text —
    is the LAST survivor. Surviving optional fields retain canonical order.
    The `cancelled` line renders only when the conversation's newest prior task
    has state `cancelled`, after the Title/Where it stands/Next fields and
    before the lookup line, through the same _render_briefing_field renderer.

    Ephemerality rule (brief 01-glance-core): skip glance-completed turns by
    default; include one ONLY when the incoming task directly continues it.
    A prior task is "glance-completed" when its task.completed event payload
    contains "glance: true". "Directly continues" is realized as the
    conversation's TRAILING glance run: a glance-completed turn is included
    when every candidate created after it is also glance-completed — the
    escalation reply arrives right after the glance answer(s) with no real
    worker turn in between. conversation_id always names the conversation's
    ROOT task (schema v3; the ledger holds no row whose conversation_id is a
    non-root task), so an equality test against a glance task's own id could
    never fire.
    """
    rows = conn.execute(
        "SELECT * FROM tasks WHERE tenant_id = ? AND conversation_id = ?"
        " ORDER BY created_at ASC, task_id ASC",
        (tenant_id, conversation_id),
    ).fetchall()
    candidates = [dict(row) for row in rows if row["task_id"] != exclude_task_id]
    # Ephemerality + warm handoff (brief 01-glance-core): skip glance-completed
    # turns by default; include exactly the trailing glance run (see docstring).
    glance_flags = [_task_has_glance_completed(conn, t["task_id"]) for t in candidates]
    trailing_start = len(candidates)
    while trailing_start > 0 and glance_flags[trailing_start - 1]:
        trailing_start -= 1
    prior = [task for index, task in enumerate(candidates)
             if not glance_flags[index] or index >= trailing_start]
    n = len(prior)
    if n == 0:
        return ""

    meta = conn.execute(
        "SELECT * FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?",
        (conversation_id, tenant_id),
    ).fetchone()

    first_line = _BRIEFING_HEAD.format(conversation_id=conversation_id, n=n)
    optional_fields: list[dict] = []
    title = _render_briefing_field(meta["title"] if meta is not None else None)
    if title:
        optional_fields.append({"key": "title", "line": f"Title: {title}\n"})
    recap = _render_briefing_field(meta["recap"] if meta is not None else None)
    if recap:
        optional_fields.append({"key": "recap", "line": f"Where it stands: {recap}\n"})
    next_action = _render_briefing_field(meta["next_action"] if meta is not None else None)
    if next_action:
        optional_fields.append({"key": "next", "line": f"Next: {next_action}\n"})
    newest_prior = prior[-1]
    if newest_prior["state"] == "cancelled" and not WP2_CANFAIL_NEUTER:
        cancelled_text = _render_briefing_field(newest_prior["request_text"])
        if cancelled_text:
            optional_fields.append({"key": "cancelled", "line": f"Last turn (cancelled before it ran): {cancelled_text}\n"})

    lookup = _briefing_lookup_line(conversation_id, ledger_path_str,
                                   role=role, tenant_id=tenant_id)

    def assemble(fields: list[dict], foot: str) -> str:
        return first_line + "".join(f["line"] for f in fields) + lookup + foot

    for foot in (_BRIEFING_FOOT_FULL, _BRIEFING_FOOT_SHORT):
        active = list(optional_fields)
        candidate = assemble(active, foot)
        if len(candidate) <= max_chars:
            return candidate

        # Progressive degradation: drop lowest-survival-priority fields first
        # (DROP_PRIORITY 0 = title is most expendable, 3 = cancelled is least);
        # on equal priority, drop the longest line.
        while active:
            drop_idx = 0
            for i in range(1, len(active)):
                best = active[drop_idx]
                cur = active[i]
                if (_DROP_PRIORITY[cur["key"]] < _DROP_PRIORITY[best["key"]] or
                        (_DROP_PRIORITY[cur["key"]] == _DROP_PRIORITY[best["key"]] and
                         len(cur["line"]) > len(best["line"]))):
                    drop_idx = i
            active.pop(drop_idx)
            candidate = assemble(active, foot)
            if len(candidate) <= max_chars:
                return candidate

    # All optional fields and foot shortened; if even the floor exceeds max_chars, never overflow.
    return ""


def build_feedback_framing(about: str, title: str | None, level: str) -> str:
    """Python twin of bridge-writer.ts's buildFeedbackFraming (byte-pinned by
    the framing golden tests on both sides)."""
    target = "task" if level == "task" else "conversation"
    clean = ""
    if title is not None:
        clean = re.sub(r"\s+", " ", title).strip().replace('"', "'")[:TITLE_MAX]
    if not clean:
        return f"(operator feedback about voice-inbox {target} {about})"
    return f'(operator feedback about voice-inbox {target} {about}, "{clean}")'


def _resolve_feedback_about(conn, tenant_id: str, about: str) -> tuple[str, str, str | None]:
    """The §3 level-resolution rule + title for a stored `feedback_about`
    marker, shared by the drain path and --self-reroute (python twin of
    routes.ts's resolveFeedbackRef). Returns (level, target_conv, title):
    `about` naming a mid-conversation task resolves task-level about the task
    with the CONTAINING conversation's title; `about` naming a conversation
    root (or an unknown id) resolves conversation-level with that
    conversation's own title."""
    ref_row = conn.execute(
        "SELECT conversation_id FROM tasks WHERE task_id = ?", (about,)
    ).fetchone()
    if ref_row is not None and ref_row["conversation_id"] != about:
        level = "task"
        target_conv = ref_row["conversation_id"]
    else:
        level = "conversation"
        target_conv = about
    title_row = conn.execute(
        "SELECT title FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?",
        (target_conv, tenant_id),
    ).fetchone()
    return level, target_conv, (title_row["title"] if title_row is not None else None)


def effective_feedback_about(task) -> str:
    """2026-11-24 feedback-inherit fix: the feedback framing, the diagnose-only
    work contract and the target-conversation briefing apply ONLY to the turn
    that carried the marker — `feedback_about` non-empty AND
    task_id == conversation_id (the root row). A follow-up turn inherits the
    root's `feedback_about` in the stored data (routes.ts keeps writing it so
    the client's origin banner works) but routes like any normal turn: no
    framing, the standing work contract, its own conversation's briefing.
    `task` is a sqlite3.Row or dict with task_id / conversation_id /
    feedback_about keys."""
    if task["task_id"] != task["conversation_id"]:
        return ""
    return (task["feedback_about"] or "").strip()


# Field order of one route-queue line (the shared cross-process contract).
QUEUE_FIELDS = ["q_id", "ts", "task_id", "tenant_id", "chat_id", "thread_id", "text", "ref_id"]

# Optional keys, appended after the frozen 8-key prefix in this fixed order and
# omitted entirely when absent (route-queue contract v4 tail, v5 2026-09-26:
# "fallback_from" — stamped by the demux ONLY on a successful cross-channel
# demotion, never a caller-set field, always the LAST key).
# v6 2026-09-28 (unified routing brain phase B): "decision" — the brain carry (phase-B spec §2.2), written only by this script, placed before fallback_from.
# v7 2026-10-19 (routing-brain-owns-dispatch): "steer_by" — WHO settled steer_mode ('operator' here at compose time when the server version-gated the pick, 'router' by the drain's ask write-back; ABSENT when a floor/degrade settled the mode); "resume" — the intake brain's resume/fresh answer ('resume' | 'fresh') from --resume-answer, written ONLY on non-steer entries. Both sit before fallback_from, which stays LAST.
# v8 2026-10-21 (unified-lean-resumes-briefs, WP-1): "lean_text" — the clean non-bloated prompt payload (task header + request + attachments + device segment only), populated alongside `text` for resumed-turn consumption; `text` retains TARGET_INJECTION_TEMPLATE + briefing for backward compatibility.
QUEUE_OPTIONAL_FIELDS = ["kind", "worker_resource", "worker_dispatch_id",
                         "steer_mode", "steer_conversation", "decision", "steer_by", "resume",
                         "lean_text", "fallback_from"]


def repo_root() -> str:
    """Repo root from this file's location (scripts/ sits three levels below it)."""
    return Path(__file__).resolve().parents[3].as_posix()


# --- Route-queue mutex -------------------------------------------------------
# Spec §7: BOTH writers of route-queue.jsonl guard appends with the same
# proper-lockfile mutex the bot's drain takes when it rewrites the file. A
# plain unlocked append loses races against the drain's read→rewrite→rename:
# the line lands in the renamed-away inode and the route decision silently
# never reaches the topic. This is a faithful mkdir-based replica of
# proper-lockfile's on-disk shape (a directory at `<file>.lock`, mtime
# staleness, rmdir release), so all three processes hold one compatible lock.

ROUTE_QUEUE_LOCK_STALE_MS = 5_000  # same value the TS writers pass
ROUTE_QUEUE_LOCK_RETRIES = 5       # same budget as the TS writers: ~1.25 s, then fail loudly
ROUTE_QUEUE_LOCK_MIN_SLEEP_S = 0.05
ROUTE_QUEUE_LOCK_MAX_SLEEP_S = 0.5


def route_queue_path() -> str:
    return os.path.join(pa_home(), "voice-inbox", "route-queue.jsonl")


def route_queue_pwa_path() -> str:
    """The pwa-channel queue file (channel wave W2 WP-3): same line format,
    same `<file>.lock` discipline, owned by the channel engine's drain.
    Writers demux into it via resolve_append_target. Twin filename of pa's
    ROUTE_QUEUE_PWA_FILENAME (contract §1.1)."""
    return os.path.join(pa_home(), "voice-inbox", "route-queue-pwa.jsonl")


@contextmanager
def route_queue_lock(queue_path: str | None = None) -> Iterator[None]:
    """Acquire the shared route-queue mutex on `queue_path` (default: the
    telegram file); release on exit (never throws on
    release). A >stale-window-old lock directory is a dead holder's leftover
    and is removed; a live holder is waited on for the retry budget, then the
    caller FAILS — an unguarded append is precisely the silent loss the
    mutex exists to prevent, so there is no unlocked fallback."""
    lock_dir = (queue_path if queue_path is not None else route_queue_path()) + ".lock"
    sleep_s = ROUTE_QUEUE_LOCK_MIN_SLEEP_S
    attempts = 0
    while True:
        try:
            os.mkdir(lock_dir)
            break  # acquired
        except (FileExistsError, PermissionError) as refusal:
            age_ms = _refused_lock_age_ms(lock_dir, refusal)
            held = age_ms is not None  # None: released between mkdir and stat — retry now
            if held and age_ms > ROUTE_QUEUE_LOCK_STALE_MS:
                shutil.rmtree(lock_dir, ignore_errors=True)  # dead holder: steal
                held = False
            if held:
                if attempts >= ROUTE_QUEUE_LOCK_RETRIES:
                    fail("route queue is locked by another writer (live lock held past "
                         f"{ROUTE_QUEUE_LOCK_RETRIES} retries); not appending unguarded — rerun "
                         "this command once the other writer finishes")
                time.sleep(sleep_s)
                sleep_s = min(sleep_s * 2, ROUTE_QUEUE_LOCK_MAX_SLEEP_S)
            # Vanish/steal paths retry immediately, but every path counts: a
            # hard ceiling stops a pathological acquire/vanish cycle from
            # spinning forever — falling through UNLOCKED (the alternative)
            # is the exact silent loss this mutex exists to prevent.
            attempts += 1
            if attempts > ROUTE_QUEUE_LOCK_RETRIES * 3:
                fail("route queue lock kept racing (vanished/stale repeatedly); "
                     "not appending unguarded — rerun this command")
    try:
        yield
    finally:
        try:
            os.rmdir(lock_dir)
        except OSError:
            pass  # stolen by a stale-check or already gone


def ensure_queue_file(queue_path: str) -> None:
    """Create the queue file before locking if absent (same convention as
    bridge-writer.ts's ensureQueueFile: proper-lockfile wants an existing
    target; a concurrent creator racing here is harmless — 'a' never truncates)."""
    if os.path.exists(queue_path):
        return
    with open(queue_path, "a", encoding="utf-8", newline="\n"):
        pass


def resolve_topic(key: str) -> tuple[int, int]:
    """Validate a `<chatId>_<threadId>` key against ~/.pa/telegram-topic-names.json."""
    chat_str, sep, thread_str = key.rpartition("_")
    if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
        fail(f"invalid topic key: {key} (expected <chatId>_<threadId>)")
    topics_path = os.path.join(pa_home(), "telegram-topic-names.json")
    if not os.path.exists(topics_path):
        fail(f"topics file missing: {topics_path}")
    with open(topics_path, "r", encoding="utf-8") as fh:
        try:
            topics = json.load(fh)
        except json.JSONDecodeError as exc:
            fail(f"topics file malformed: {exc}")
    if not isinstance(topics, dict):
        fail("topics file malformed: expected an object keyed by chat id")
    entry = topics.get(chat_str, {})
    entry = entry.get(thread_str) if isinstance(entry, dict) else None
    # Registry entries come in two shapes — the legacy bare string
    # ("<tid>": "<name>") and the {"name": ..., "description": ...} dict.
    # Every other reader (setup-topics' same-name skip, the bot's
    # loadTopicNames, existing_thread_for_name) accepts both; resolve_topic
    # must too, or a legacy entry names a real topic yet refuses routing.
    entry_name = entry if isinstance(entry, str) else (
        entry.get("name") if isinstance(entry, dict) else None)
    if not isinstance(entry_name, str) or not entry_name:
        fail(f"unknown topic: {key} (not in telegram-topic-names.json)")
    return int(chat_str), int(thread_str)


# parseInt(keyPart, 10) mirror — the canonical parser builds entry keys as
# `<chatId>_<parseInt(threadStr)>`: leading whitespace/sign tolerated, digits
# read until the first non-digit, NaN when there are none. A stored key only
# matches a lookup when its canonicalized form equals the requested key.
_THREAD_KEY_INT_RE = re.compile(r"^\s*[+-]?\d+")


def _canonical_thread_key(chat_str: str, thread_str: str) -> str | None:
    m = _THREAD_KEY_INT_RE.match(thread_str)
    if m is None:
        return None
    return f"{chat_str}_{int(m.group(0))}"


def resolve_conversation_channel(key: str) -> dict:
    """Resolve a conversation key's channel. Registry `channel` field wins;
    absent ⇒ chat scope '0' ⇒ 'pwa', else 'telegram'; absent entry ⇒ same
    scope rule. Never raises — a classifier, not a validator (twin of the pa
    side's resolveConversationChannel).
    Returns {"key": key, "channel": "telegram"|"pwa", "entry": dict|None}.

    Entry recognition mirrors parseTopicRegistryJson exactly: a stored thread
    key counts only through its canonical (`parseInt`) form, a dict entry only
    with a non-empty `name`, a legacy string only when non-empty — anything
    else is no entry and classifies by scope alone."""
    sep = key.rfind("_")
    chat_str = key[:sep] if sep != -1 else key
    entry: dict | None = None
    registry = load_topic_registry()
    chat = registry.get(chat_str)
    if isinstance(chat, dict) and sep != -1:
        for thread_str, value in chat.items():
            if _canonical_thread_key(chat_str, thread_str) != key:
                continue
            if isinstance(value, dict):
                name = value.get("name")
                if isinstance(name, str) and name:
                    entry = value
                    break
            elif isinstance(value, str) and value:
                # Legacy bare-string entry: present, but carries no channel
                # field — normalize to the dict shape the contract declares.
                entry = {"name": value}
                break
    channel = "telegram"
    if isinstance(entry, dict) and entry.get("channel") in ("telegram", "pwa"):
        channel = entry["channel"]
    elif chat_str == "0":
        channel = "pwa"
    return {"key": key, "channel": channel, "entry": entry}


def remap_dead_destination(key: str) -> str:
    """WP-B (telegram-rehome wave, 2026-11-16): a dead destination's live pwa
    successor, or the key unchanged.

    Dead classification (wave SPEC §1): a row OUTSIDE chat `0` whose resolved
    channel is 'telegram' (an explicit stamp, or an absent one — absent
    channel on a non-zero scope classifies telegram), or which carries
    `hidden: true`. Chat-`0` rows are never dead. The successor lookup, among
    chat-`0` entries that are NOT hidden, in order (lane-librarian wave SPEC
    §2.1, 2026-11-18): (0) the dead row's own `merged_into` stamp, when it
    matches `^0_\\d+$`, names an existing non-hidden chat-`0` row, and is not
    the dead key itself; (a) `area_id == <oldKey>`;
    (b) `lineage.parent == <oldKey>` (newest `splitAt` wins); (c)
    case-insensitive `name` equal to the dead row's name. No match ⇒ the key
    unchanged. A missing, malformed, self-referencing, or dead-targeting
    `merged_into` falls through to (a)/(b)/(c) — never raises.

    READER path: tolerant load, no lock, never raises. A missing or corrupt
    registry (load_topic_registry ⇒ {}) reads as no successor — fail OPEN: a
    registry glitch must not strand or park deliverable tasks. C11 is
    preserved: resolve_topic keeps resolving hidden rows; this helper sits
    only on the target-selection seam AFTER it.
    """
    chat_str, sep, thread_str = key.rpartition("_")
    if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
        return key
    if chat_str == "0":
        return key
    resolved = resolve_conversation_channel(key)
    entry = resolved["entry"]
    hidden = isinstance(entry, dict) and bool(entry.get("hidden"))
    if resolved["channel"] != "telegram" and not hidden:
        return key
    dead_name = entry.get("name") if isinstance(entry, dict) else None
    registry = load_topic_registry()
    chat0 = registry.get("0")
    if not isinstance(chat0, dict):
        return key
    # (0) merged-into: the dead row's own stamp wins (twin arm order —
    # voice-inbox-fallback.ts successorForDeadTopic, topic_consolidation.py
    # successor_for_dead_topic; edited only together).
    merged_into = entry.get("merged_into") if isinstance(entry, dict) else None
    if (isinstance(merged_into, str)
            and re.fullmatch(r"0_\d+", merged_into)
            and merged_into != key):
        for stored_thread, value in chat0.items():
            canonical = _canonical_thread_key("0", stored_thread)
            if (canonical == merged_into and isinstance(value, dict)
                    and not value.get("hidden")):
                return canonical
    lineage_key = None
    lineage_split = None
    name_key = None
    for stored_thread, value in chat0.items():
        canonical = _canonical_thread_key("0", stored_thread)
        if canonical is None or not isinstance(value, dict):
            continue
        if value.get("hidden"):
            continue
        name = value.get("name")
        if not isinstance(name, str) or not name:
            continue
        if value.get("area_id") == key:
            return canonical
        lineage = value.get("lineage")
        if isinstance(lineage, dict) and lineage.get("parent") == key:
            split = lineage.get("splitAt")
            split = split if isinstance(split, str) else ""
            if lineage_key is None or split > lineage_split:
                lineage_key, lineage_split = canonical, split
            continue
        if (name_key is None and isinstance(dead_name, str) and dead_name
                and name.lower() == dead_name.lower()):
            name_key = canonical
    if lineage_key is not None:
        return lineage_key
    return name_key if name_key is not None else key


def remap_topic_pair(chat_id: int, thread_id: int) -> tuple[int, int]:
    """Main-flow wrapper over remap_dead_destination for an already-parsed
    target pair; notes the re-placement on stderr when it fires (E4
    machine-log register — never an operator-facing reason template)."""
    key = f"{chat_id}_{thread_id}"
    remapped = remap_dead_destination(key)
    if remapped == key:
        return chat_id, thread_id
    print(f"[INFO] dead topic {key} re-placed to successor {remapped}",
          file=sys.stderr)
    r_chat, _, r_thread = remapped.rpartition("_")
    return int(r_chat), int(r_thread)


# --- Route-stage topic formation (operator feature, 2026-09-14; informed-
# decision rework same day; mint guard 2026-09-24; pwa-lane-only mint —
# telegram-elimination wave 2026-11-14) ---------------------------------------
# When the caller passes --create-topic, the router FORMS a destination lane
# instead of forcing the fallback bucket — but ONLY on a conversation root
# task carrying an explicit valid --topic-name. A mid-conversation task
# (conversation_id != task_id) never reaches formation: the mint is refused
# and the task routes to the caller's --topic, which the placement upstream
# already chose (the 2026-09-24 fragment-mint incident: non-root tasks minted
# topics named from transcript fragments; unified routing brain phase E
# retired the anchor lookup that used to pick the topic here). Minting
# without a valid --topic-name is refused the same way — the deterministic
# transcript-derivation fallback is retired (it produced "Don't Still Looks
# Same Refreshed Page").
#
# Since the telegram-elimination wave the ONLY mint transport is a pwa lane:
# a `0_<seq>` entry in the topic registry, minted/registered via
# mint_pwa_lane (setup-topics-style tmp+rename inside the registry lock) —
# no Telegram API call, no token. The createForumTopic placement arm is
# deleted; a requested or configured 'telegram' mint channel REFUSES to the
# caller's bucket (resolve_mint_channel, the python twin of pa's
# resolveMintChannel). Formation consults the chat-'0' registry lanes (name
# match, case-insensitive — a same-named lane takes the task as 'reused',
# description backfilled when absent), and the routing_reason records WHY
# ('formed <name>: no existing topic matched by name'; 'existing topic
# matched: <name>' on reuse).
#
# On ANY refusal (invalid name, fixed mint policy, refused channel) the task
# falls back to the caller's --topic bucket with a reason note, so placement
# never depends on formation.
#
# Conscious-decision takeover seam (designed, NOT yet wired — these flags do
# not exist today): a --print-context flag would print the minimal decisive
# context (message + lanes with descriptions) and a --decision-file flag
# would consume an LLM routing judge's decision over exactly that context
# (the bot's orchestrator/judge path is the precedent). On-demand depth —
# looking into a lane's transcripts when a description isn't decisive — is
# the judge's to fetch, never bundled here.

TOPIC_NAME_MAX = 40
TOPIC_NAME_SOURCE_MAX = 220          # scan window over the transcript/request
TOPIC_NAME_WORD_TARGET = 6           # first 4-6 meaningful words per the design
TOPIC_DESCRIPTION_MAX = 160          # registry purpose line; matches the bot's MAX_DESCRIPTION_LEN

NAME_STOPWORDS = frozenset("""
a an the and or but if then else for of to in on at by with from about into over under after before
is are was were be been being am do does did done doing have has had having i we you he she it they
them me my mine our ours your yours their theirs his her hers its this that these those there here
can could will would shall should may might must please let us so as no not now just also very
really some any what when where which who whom whose why how um uh hmm er ah oh okay ok yeah yes
hey hi thanks thank want need know try make get give tell show help
""".split())


def _utc_today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def derive_topic_name(text: str, date_str: str | None = None) -> str:
    """Short title-cased noun phrase from the task's transcript/request: the
    first <=6 meaningful (non-stopword, non-filler, alphanumeric) words, capped
    at TOPIC_NAME_MAX chars on a word boundary. Empty or garbage input (nothing
    left after stopword/filler/punctuation filtering) falls back to
    'New work <UTC date>'."""
    words = re.sub(r"\s+", " ", (text or "")[:TOPIC_NAME_SOURCE_MAX]).strip().split()
    picked: list[str] = []
    for word in words:
        cleaned = word.strip(".,!?;:'\"()[]{}…-—`*")
        if not cleaned or cleaned.lower() in NAME_STOPWORDS:
            continue
        if not re.search(r"[A-Za-z0-9]", cleaned):
            continue
        picked.append(cleaned)
        if len(picked) >= TOPIC_NAME_WORD_TARGET:
            break
    if not picked:
        return f"New work {date_str or _utc_today()}"
    name = " ".join(w[:1].upper() + w[1:] for w in picked)
    while len(name) > TOPIC_NAME_MAX and " " in name:
        name = name.rsplit(" ", 1)[0]
    return name[:TOPIC_NAME_MAX] if name else f"New work {date_str or _utc_today()}"


def validate_topic_name(name: str) -> bool:
    """Noun-phrase shape gate for --topic-name (2026-09-22 wave): 1-5 words,
    <=TOPIC_NAME_MAX chars, no sentence punctuation (.!?;:,), every word
    starting with an uppercase letter or a digit. Rejects transcript
    fragments; accepts 'Car Shopping', 'Investment Research', '3D Printing'."""
    value = (name or "").strip()
    if not value or len(value) > TOPIC_NAME_MAX:
        return False
    if any(ch in value for ch in ".!?;:,"):
        return False
    words = value.split()
    if len(words) > 5:
        return False
    return all(w == '&' or w[0].isupper() or w[0].isdigit() for w in words)


def derive_topic_description(text: str) -> str:
    """Purpose line from the arriving work, capped at TOPIC_DESCRIPTION_MAX."""
    value = re.sub(r"\s+", " ", (text or "").strip())
    return value[:TOPIC_DESCRIPTION_MAX]


def existing_thread_for_name(registry: dict, chat_key: str, name: str) -> int | None:
    """The chat's existing topic whose name matches `name` (case-insensitive) —
    the same-name skip from setup-topics' idempotency check, reused so the
    task JOINS the topic the name matches instead of minting a duplicate."""
    chat = registry.get(chat_key)
    if not isinstance(chat, dict):
        return None
    for thread_str, entry in chat.items():
        entry_name = entry if isinstance(entry, str) else (
            entry.get("name") if isinstance(entry, dict) else None)
        if isinstance(entry_name, str) and entry_name.strip().lower() == name.strip().lower():
            try:
                return int(thread_str)
            except ValueError:
                continue
    return None


def register_new_topic(chat_key: str, thread_id: int, name: str, description: str,
                       channel: str = "telegram") -> None:
    """Registry write per setup-topics' exact mechanism: entry
    {"name": ..., "description": ..., "channel": ...} under
    registry[chatId][threadId], atomic tmp+rename. RETAINED as the pinned
    registry writer (tests/test_channel_mint.py + test_route_mint_guard.py
    drive it directly); the mint path itself uses mint_pwa_lane since the
    telegram-elimination wave (2026-11-14). The whole read-modify-write
    runs under topic_registry_lock (2026-09-25 channel wave) — a fresh load
    inside the lock is what keeps a concurrent writer's entry from being
    clobbered by this save. The in-lock load is STRICT (§3.3.3): a file that
    fails to parse, or a non-dict chat bucket, refuses — the tolerant
    {}-on-corrupt read would overwrite the whole registry with this one
    entry."""
    with topic_registry_lock():
        registry = _load_topic_registry_strict("register")
        existing_bucket = registry.get(chat_key)
        if existing_bucket is not None and not isinstance(existing_bucket, dict):
            fail(f"topics file malformed inside register: chat '{chat_key}' is not an object")
        chat = registry.setdefault(chat_key, {})
        key = str(thread_id)
        existing = chat.get(key)
        entry = existing if isinstance(existing, dict) else {}
        entry["name"] = name
        # Unconditional per the pinned entry shape (test_worker_scripts.py
        # pins {"name","description","channel"} verbatim — python minted
        # entries always carry the key, even "").
        entry["description"] = description
        entry["channel"] = channel
        chat[key] = entry
        path = os.path.join(pa_home(), "telegram-topic-names.json")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(registry, fh, indent=2, ensure_ascii=False)
        os.replace(tmp, path)


def ensure_topic_description(chat_key: str, thread_id: int, description: str) -> None:
    """Add a purpose description to an existing registry entry that lacks one.
    RETAINED as the pinned registry backfill writer
    (tests/test_route_mint_guard.py drives it directly); the mint path's
    backfill runs inside mint_pwa_lane since the telegram-elimination wave
    (2026-11-14). Rewrites the file ONLY when something actually changed — an
    already-described entry leaves the registry untouched (a no-op rewrite would still
    pay the whole read-modify-write race window for nothing). Runs under
    topic_registry_lock (2026-09-25 channel wave)."""
    if not description:
        return  # nothing to backfill — a falsy description never writes
    with topic_registry_lock():
        registry = _load_topic_registry_strict("description backfill")
        chat = registry.get(chat_key)
        if not isinstance(chat, dict):
            return
        key = str(thread_id)
        entry = chat.get(key)
        if isinstance(entry, str):
            chat[key] = {"name": entry, "description": description,
                         "channel": "pwa" if chat_key == "0" else "telegram"}
        elif isinstance(entry, dict):
            if entry.get("description"):
                return  # already described — nothing to write
            entry["description"] = description
        else:
            return
        path = os.path.join(pa_home(), "telegram-topic-names.json")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(registry, fh, indent=2, ensure_ascii=False)
        os.replace(tmp, path)


def load_topic_registry() -> dict:
    """setup-topics' loadRegistry twin: {} on missing/corrupt (creation's
    registry read must never hard-fail; the caller's --topic bucket already
    validated against the same file via resolve_topic). READER-path only —
    a writer's in-lock load goes through _load_topic_registry_strict so a
    corrupt file can never be {}-clobbered by a single-entry save."""
    try:
        with open(os.path.join(pa_home(), "telegram-topic-names.json"), encoding="utf-8") as fh:
            registry = json.load(fh)
        return registry if isinstance(registry, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _load_topic_registry_strict(caller: str) -> dict:
    """The mint/allocation-arm of load_topic_registry (§3.3.3): an existing
    file that fails json.load, or parses to a non-dict, refuses via fail() —
    a locked read-modify-write never writes onto a file it could not parse.
    An absent file reads {} (the write creates it)."""
    path = os.path.join(pa_home(), "telegram-topic-names.json")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fh:
            registry = json.load(fh)
    except json.JSONDecodeError as exc:
        fail(f"topics file malformed inside {caller}: {exc}")
    if not isinstance(registry, dict):
        fail(f"topics file malformed inside {caller}: expected an object "
             "keyed by chat id")
    return registry


_YAML12_LOADER = None


def _yaml12_loader():
    """PyYAML SafeLoader subclass whose implicit scalar resolution matches the
    YAML 1.2 core schema — the dialect the twin writer's `yaml` (npm) parser
    uses (bridge-writer.ts channelsBlock) — on every scalar the channels
    config consumes; the known divergences are listed at the bottom. PyYAML
    resolves YAML 1.1 scalars:
    an unquoted `0_0` reads as int 0, `no`/`off` as False, `1_000` as int
    1000, `0b101`/`017`/`1:30` as ints, `2026-09-26` as a date — under 1.2
    every one of those stays a string. Both demux twins must resolve the
    channels: block identically or a config written for one dialect silently
    flips the other's decision (verified live: `enabled: no` stayed enabled
    under TS but demoted under py; `default_conversation: 0_0` unquoted
    demoted under TS but failed py's isinstance(str) → wrote to the wrong
    file, where the foreign-line guard would drop it).

    Built once and cached; ONLY load_channels_config uses it — every other
    yaml consumer keeps the standard dialect. The resolver table is copied
    per-key before mutation: PyYAML's own add_implicit_resolver copies the
    DICT but shares its lists, so a naive subclass leaks resolver appends
    back into SafeLoader. 1.2 int resolution is decimal+hex only. Known
    divergences from the JS parse, none reachable by a demux decision:
    `0o17` stays a string here (int 15 in JS — no resolver matches `0o`)
    and `0123`-style leading-zero ints resolve as python octal (83 vs JS's
    decimal 123); both fail isinstance(str)/literal-false identically.
    """
    global _YAML12_LOADER
    if _YAML12_LOADER is not None:
        return _YAML12_LOADER
    import yaml

    class _Yaml12Loader(yaml.SafeLoader):
        pass

    yaml11_only = {"tag:yaml.org,2002:bool", "tag:yaml.org,2002:int",
                   "tag:yaml.org,2002:float", "tag:yaml.org,2002:timestamp",
                   "tag:yaml.org,2002:merge", "tag:yaml.org,2002:value"}
    _Yaml12Loader.yaml_implicit_resolvers = {
        first: [(tag, regexp) for tag, regexp in resolvers
                if tag not in yaml11_only]
        for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }
    _Yaml12Loader.add_implicit_resolver(
        "tag:yaml.org,2002:bool",
        re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$"),
        list("tTfF"))
    _Yaml12Loader.add_implicit_resolver(
        "tag:yaml.org,2002:int",
        re.compile(r"^(?:[-+]?[0-9]+|0x[0-9a-fA-F]+)$"),
        list("-+0123456789"))
    _Yaml12Loader.add_implicit_resolver(
        "tag:yaml.org,2002:float",
        re.compile(
            r"^(?:[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?"
            r"|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$"),
        list("-+0123456789."))
    _YAML12_LOADER = _Yaml12Loader
    return _YAML12_LOADER


def load_channels_config() -> dict:
    """The `channels:` mapping from <PA_HOME>/config.yaml (2026-09-25 channel
    wave). Never raises — a missing yaml install, a missing/unparseable
    config, or a non-mapping block all read as {} (resolve_mint_channel then
    falls back to the telegram default, the zero-behavior-change rule).
    Parsed under _yaml12_loader so scalar resolution matches the TS twin's
    `yaml` (npm 1.2-core) parse on every scalar the channels config consumes —
    see that helper for the boundary and the two known divergences (both
    unreachable by a demux decision)."""
    try:
        import yaml  # noqa: PLC0415 — optional dep; absent means no channels config
    except ImportError:
        return {}
    try:
        with open(os.path.join(pa_home(), "config.yaml"), encoding="utf-8") as fh:
            # yaml.load with an explicit SafeLoader subclass (not the unsafe
            # default Loader) — the 1.2-dialect twin of yaml.safe_load.
            parsed = yaml.load(fh, Loader=_yaml12_loader())
    except (OSError, yaml.YAMLError):
        return {}
    if not isinstance(parsed, dict):
        return {}
    block = parsed.get("channels")
    return dict(block) if isinstance(block, dict) else {}


def resolve_mint_channel(requested: str | None, cfg: dict) -> str | None:
    """Mirror of pa's channels.ts resolveMintChannel (telegram-elimination
    wave, 2026-11-14 — SPEC § 2.3): 'pwa' is the ONLY mint channel. A
    requested 'telegram' — or a configured `default_mint_channel: telegram`
    (or any other non-'pwa' value) — REFUSES (None); the caller falls back to
    its `--topic` bucket. An absent default resolves 'pwa' (the new
    DEFAULT_CHANNELS default). The literal-false doctrine stands: pwa is off
    ONLY when its config block literally says `enabled: false`. Frozen
    registry entries still resolve read-only elsewhere; this helper never
    reads the registry. Twin of resolveMintChannel in pa/src/lib."""
    default_raw = cfg.get("default_mint_channel") if isinstance(cfg, dict) else None
    if requested is not None:
        resolved: str | None = requested
    else:
        resolved = "pwa" if default_raw in (None, "pwa") else None
    if resolved != "pwa":
        return None
    block = cfg.get("pwa") if isinstance(cfg, dict) else None
    if isinstance(block, dict) and block.get("enabled") is False:
        return None
    return "pwa"


def read_mint_policy(pa_home_path: str) -> str:
    """The `topics.mint_policy` value from <pa_home_path>/config.yaml (phase-4
    WP-C, spec §4.3/§4.6): stdlib-only bounded line-scanner — NO PyYAML, NO
    subprocess (unlike load_channels_config, which does use PyYAML) — because
    this reads a config surface that must stay parseable even when the yaml
    dep is absent. Missing file, missing `topics:` block, or missing
    `mint_policy:` key inside it all mean 'fixed' SILENTLY (absent config is
    not a warning case); an invalid value warns once to stderr (message
    contains '[WARN]' and 'mint_policy') and still defaults to 'fixed'.
    Never raises."""
    path = os.path.join(pa_home_path, "config.yaml")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return "fixed"
    in_topics_block = False
    for raw_line in lines:
        line = raw_line.rstrip("\n").rstrip("\r")
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if indent == 0:
            in_topics_block = stripped.rstrip() == "topics:" or stripped.startswith("topics:")
            continue
        if not in_topics_block:
            continue
        if stripped.startswith("mint_policy:"):
            value = stripped[len("mint_policy:"):].strip()
            # Strip inline comments, then surrounding quotes.
            hash_idx = value.find("#")
            if hash_idx != -1:
                value = value[:hash_idx].strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            if value in ("fixed", "open"):
                return value
            print(f"[WARN] topics.mint_policy: invalid value {value!r}; "
                  f"defaulting to 'fixed'", file=sys.stderr)
            return "fixed"
    return "fixed"


def read_notes_digest(conn, tenant_id: str, conversation_id: str) -> str:
    """The conversation's stored notes digest (conversation_notes_state), or
    "" — a missing table, row or non-text value all read as "". Never raises."""
    try:
        row = conn.execute(
            "SELECT digest_text FROM conversation_notes_state"
            " WHERE tenant_id = ? AND conversation_id = ?",
            (tenant_id, conversation_id)).fetchone()
    except sqlite3.Error:
        return ""
    if row is None:
        return ""
    value = row[0]
    return value if isinstance(value, str) else ""


def read_global_default_topic(pa_home_path: str) -> tuple[int, int] | None:
    """The global default destination for pin-less placements:
    `voice_inbox.default_topic` when set, else the REQUIRED
    `voice_inbox.inbox_topic` (<pa_home_path>/config.yaml). Same bounded
    stdlib line-scanner as read_mint_policy (no PyYAML). Missing
    file/block/key, or a value without a valid `<chatId>_<threadId>` shape,
    reads as None silently — a config fault never widens the join override.
    Never raises. WP-5 (2026-11-14, vi-b54bcd61ec42): the equality gate that
    tells a join the caller's --topic is the pin-less default, not a
    deliberate pick."""
    path = os.path.join(pa_home_path, "config.yaml")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return None
    in_block = False
    value_by_key: dict[str, str] = {}
    for raw_line in lines:
        line = raw_line.rstrip("\n").rstrip("\r")
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if indent == 0:
            in_block = stripped.rstrip() == "voice_inbox:" or stripped.startswith("voice_inbox:")
            continue
        if not in_block:
            continue
        for key in ("default_topic", "inbox_topic"):
            if stripped.startswith(key + ":") and key not in value_by_key:
                value = stripped[len(key) + 1:].strip()
                hash_idx = value.find("#")
                if hash_idx != -1:
                    value = value[:hash_idx].strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                value_by_key[key] = value
    raw = value_by_key.get("default_topic") or value_by_key.get("inbox_topic")
    if not raw:
        return None
    chat_str, sep, thread_str = raw.rpartition("_")
    if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
        return None
    return int(chat_str), int(thread_str)


def parse_decision_json(raw: str, parser: argparse.ArgumentParser) -> dict:
    """Validate a brain carry (phase-B spec §2.2) and return it in canonical
    key order. Any violation is a parser error (exit 2) with one of the four
    pinned texts E1-E4. Twin of pa/src/lib/model-router/brain.ts parseBrainCarry."""
    if len(raw) > BRAIN_CARRY_MAX_CHARS:
        parser.error("--decision-json is longer than 2000 characters")
    try:
        data = json.loads(raw)
    except ValueError:
        parser.error("--decision-json must be a JSON object")
    if not isinstance(data, dict):
        parser.error("--decision-json must be a JSON object")
    for key in data:
        if key not in CARRY_KEYS:
            parser.error(f"--decision-json has an unknown key: {key}")

    def bad(field: str) -> NoReturn:
        parser.error(f"--decision-json field {field} is invalid")

    if data.get("v") != 1 or isinstance(data.get("v"), bool):
        bad("v")
    if data.get("tier") not in CARRY_TIERS:
        bad("tier")
    score = data.get("score")
    if not isinstance(score, int) or isinstance(score, bool) or not 1 <= score <= 5:
        bad("score")
    chain = data.get("chain")
    if (not isinstance(chain, list) or not 1 <= len(chain) <= 16
            or not all(isinstance(w, str) and CARRY_WORKER_RE.fullmatch(w) for w in chain)
            or len(set(chain)) != len(chain)):
        bad("chain")
    hops = data.get("hops")
    if not isinstance(hops, list) or len(hops) > 16:
        bad("hops")
    clean_hops = []
    for hop in hops:
        if (not isinstance(hop, dict) or set(hop) - {"worker", "model", "effort"}
                or not isinstance(hop.get("worker"), str) or not CARRY_WORKER_RE.fullmatch(hop["worker"])):
            bad("hops")
        for opt in ("model", "effort"):
            if opt in hop and (not isinstance(hop[opt], str) or not 1 <= len(hop[opt]) <= 128):
                bad("hops")
        clean_hops.append({k: hop[k] for k in ("worker", "model", "effort") if k in hop})
    out = {"v": 1, "tier": data["tier"], "score": score, "chain": list(chain), "hops": clean_hops}
    if "confidence" in data:
        if data["confidence"] not in ("high", "low"):
            bad("confidence")
        out["confidence"] = data["confidence"]
    if "effort_proj" in data:
        if data["effort_proj"] not in ("applied", "nearest", "recategorize"):
            bad("effort_proj")
        out["effort_proj"] = data["effort_proj"]
    if "rung" in data:
        if data["rung"] != 2 or isinstance(data["rung"], bool):
            bad("rung")
        out["rung"] = 2
    return out


def build_route_base(task_id: str, reason: str, request_text: str, repo: str,
                     framing: str, attachments_segment: str,
                     device_segment: str,
                     conversation_id: str | None = None,
                     ledger_path_str: str | None = None,
                     max_text: int = ROUTE_TEXT_MAX,
                     floor: int | None = None,
                     role: str = "operator", tenant_id: str = "") -> tuple[str, str]:
    """The briefing-budget base for a plain route entry: the target template
    rendered with `briefing=''`, then — when that base would eat the briefing
    floor (WP-2, 2026-10-15: the incident shape, a ~450-char voice request,
    drove the budget to 127 < CONVERSATION_BRIEFING_MIN on all three budget
    sites) — with the request clamped: truncated at a word boundary and
    pointed at task_request.py show via the existing STEER_REQUEST_POINTER
    mechanism (the steer path's established pattern). The clamp keeps the
    computed briefing budget at or above the briefing builder's REAL minimum
    for ANY request length — conversation_briefing_floor (WP-2 delta
    2026-10-15: the shipped CONVERSATION_BRIEFING_MIN reserve let a budget of
    202 past the >= MIN gate while the builder's 313-char floor still dropped
    the briefing; the reserve now keys on the floor the caller's real
    conversation id and ledger path produce, falling back to
    CONVERSATION_BRIEFING_MIN_FIT when the caller passes neither).

    `floor` (2026-11-03 red8): callers that already know the briefed
    conversation has NO prior turns pass 0 — the briefing renders '' there no
    matter how the budget lands, so reserving floor bytes (and clamping a
    request to make room for a briefing that will never exist) is pure loss.
    None keeps the legacy self-computed reserve.

    `max_text` keys the clamp to the caller's entry-text cap: the plain cap
    ROUTE_TEXT_MAX (default)
    (since WP-S1, 2026-11-10, no production caller passes the steer cap: a steer's cold text composes under the plain cap).

    Returns `(base, clamped_request)`. `base` feeds
    min(CONVERSATION_BRIEFING_MAX, max_text - len(base)) at every
    budget site; the final entry render must use `clamped_request` (byte-
    identical to the input when the clamp no-ops, so short-request goldens
    never move from the clamp). DEGENERATE zone (2026-11-03 red8): the
    anti-anchoring + live-lines template growth (+312 chars on 2026-11-02/03)
    put base_without + pointer + floor past BOTH caps — steer continuations
    hit keep < 1 at PRODUCTION path lengths (keep −76), and the old
    pointer-only render dropped the floor there, so the F1 gate refused EVERY
    steer continuation at composition. In that zone the F1 briefing wins and
    the request truncates hard WITHOUT the pointer: a pointer-only base
    cannot fit floor bytes inside STEER_MESSAGE_LIMIT, and the briefing's
    lookup line is the worker's retrieval path for the full text. The
    non-degenerate clamp (word-boundary truncate + pointer) is unchanged.

    The reason no longer participates in budget blowout (WP-B, 2026-11-06):
    `render_reason` is applied to the reason in both renders; the degenerate
    zone now only triggers on genuinely huge request text."""
    # Clamp the rendered reason so it never inflates the base and drops the
    # briefing budget below the floor (WP-B). The stored routing_reason keeps
    # the full text; this clamp is render-only.
    rendered_reason = render_reason(reason)
    role_slots = injection_slots_for_role(role, tenant_id)
    rendered = TARGET_INJECTION_TEMPLATE.format(
        task_id=task_id, reason=rendered_reason, request_text=request_text, repo=repo,
        briefing="", framing=framing, attachments=attachments_segment,
        device_segment=device_segment,
        work_contract=work_contract_for_framing(framing, role),
        **role_slots)
    pointer = STEER_REQUEST_POINTER.format(repo=repo, task_id=task_id)
    if floor is None:
        if conversation_id is None or ledger_path_str is None:
            floor = CONVERSATION_BRIEFING_MIN_FIT
        else:
            floor = conversation_briefing_floor(conversation_id, ledger_path_str,
                                                role=role, tenant_id=tenant_id)
    # 2026-10-25: a feedback turn's contract bytes earn their own headroom so
    # its briefing budget matches the pre-contract render (see
    # route_text_max_for_framing).
    effective_max = route_text_max_for_framing(framing, max_text)
    # No prior turns → no briefing, no reserve, no clamp (floor=0 callers).
    if floor <= 0:
        return rendered, request_text
    base_without = len(rendered) - len(request_text)
    # Clamp only when the UNCLAMPED budget would fall below the briefing
    # floor — a request whose briefing already fits is never truncated (the
    # shipped WP-2 form keyed the early return on a pointer-reserving
    # allowance instead, clamping up to len(pointer)+1 chars of request whose
    # briefing already fit). When clamping, `keep` reserves the pointer and
    # one separator so the clamped render stays at or under
    # effective_max - floor: the budget the call sites compute is >= floor,
    # exactly floor when the word boundary costs nothing.
    if effective_max - len(rendered) >= floor:
        return rendered, request_text
    keep = (effective_max - floor) - base_without - len(pointer) - 1
    if keep < 1:
        # Degenerate: even the pointer cannot share the cap with the floor.
        # Hard-truncate WITHOUT it — the floor rides (F1), the lookup line
        # retrieves the full text (see docstring).
        keep = (effective_max - floor) - base_without - 1
        clamped = request_text[:max(keep, 0)].rstrip()
        cut = clamped.rfind(" ")
        if cut > 0:
            clamped = clamped[:cut]
    else:
        clamped = request_text[:keep].rstrip()
        cut = clamped.rfind(" ")
        if cut > 0:
            clamped = clamped[:cut]
        clamped = clamped + " " + pointer
    base = TARGET_INJECTION_TEMPLATE.format(
        task_id=task_id, reason=rendered_reason, request_text=clamped, repo=repo,
        briefing="", framing=framing, attachments=attachments_segment,
        device_segment=device_segment,
        work_contract=work_contract_for_framing(framing, role),
        **role_slots)
    return base, clamped


def _numeric_key(value) -> tuple:
    try:
        return (0, int(value))
    except (TypeError, ValueError):
        return (1, 0)


def _proposal_bucket_key(registry: dict) -> str | None:
    """Phase D (unified routing brain, spec D-D12): the key nightly
    consolidation reads area proposals from — twin of
    topic_consolidation._resolve_bucket's key and pa topic-registry.ts
    resolveProposalBucketKey: the first kind:'bucket' row in numeric chat
    then thread order; else '<chat>_0' of the first chat holding a thread-0
    row; else None."""
    chats = [c for c in registry if isinstance(registry.get(c), dict)]
    for chat in sorted(chats, key=_numeric_key):
        threads = registry[chat]
        for thread in sorted(threads, key=_numeric_key):
            entry = threads.get(thread)
            if isinstance(entry, dict) and entry.get("kind") == "bucket":
                return f"{chat}_{thread}"
    for chat in sorted(chats, key=_numeric_key):
        if "0" in registry[chat]:
            return f"{chat}_0"
    return None


def _bucket_key_for_chat(chat_id: int) -> str | None:
    """The chat's bucket topic key for a mint-refusal proposal: the
    registry's kind:'bucket' entry wins; otherwise <chatId>_0. Chat 0 (pwa) resolves the key nightly consolidation reads (_proposal_bucket_key; None when the registry has no bucket and no thread-0 row, and the caller warns-and-skips)."""
    if chat_id == 0:
        # Phase D: a pwa proposal lands where nightly consolidation reads.
        return _proposal_bucket_key(load_topic_registry())
    registry = load_topic_registry()
    chat = registry.get(str(chat_id))
    if isinstance(chat, dict):
        for thread_str, entry in chat.items():
            if isinstance(entry, dict) and entry.get("kind") == "bucket":
                return f"{chat_id}_{thread_str}"
    return f"{chat_id}_0"


def emit_proposal(chat_id: int, name: str, reason: str, task_id: str) -> None:
    """Best-effort `area_proposed` event for a refused mint (spec §4.3, C12):
    `pa topic-events add <bucket_key> --kind area_proposed --ref <task_id>
    --detail "<name> | <reason>"`. Never raises — a failure prints one
    [WARN] and the routing already committed stands. Chat 0 (the RESERVED
    PWA inbox lane) skips the event with a [WARN] mentioning 'PWA inbox'."""
    bucket_key = _bucket_key_for_chat(chat_id)
    if bucket_key is None:
        print(f"[WARN] area_proposed skipped: chat {chat_id} has no bucket "
              f"(0 is the RESERVED PWA inbox lane)", file=sys.stderr)
        return
    exe = shutil.which("pa")
    if not exe:
        print("[WARN] area_proposed event not recorded: pa executable not found", file=sys.stderr)
        return
    try:
        proc = subprocess.run(
            [exe, "topic-events", "add", bucket_key, "--kind", "area_proposed",
             "--ref", task_id, "--detail", f"{name} | {reason}"],
            capture_output=True, encoding="utf-8", errors="replace", timeout=15,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"rc={proc.returncode}: {(proc.stderr or '').strip()}")
    except Exception as exc:  # noqa: BLE001 — best-effort, never breaks routing
        print(f"[WARN] area_proposed event not recorded: {exc}", file=sys.stderr)


# --- Topic-registry mutex (2026-09-25 channel wave W1) ------------------------
# Every registry WRITER serializes on this proper-lockfile-compatible mkdir
# lock — a verbatim port of route_queue_lock retargeted at
# telegram-topic-names.json.lock, so pa's topic-registry-lock.ts, the bot's
# saveTopicNames and these python writers hold ONE compatible lock. Readers
# never take it. NOT reentrant: calling a lock-taking registry writer inside
# the lock is a spec violation.

TOPIC_REGISTRY_LOCK_STALE_MS = 5_000  # same value the TS writers pass
TOPIC_REGISTRY_LOCK_RETRIES = 5       # same budget as the TS writers, then fail loudly
TOPIC_REGISTRY_LOCK_MIN_SLEEP_S = 0.05
TOPIC_REGISTRY_LOCK_MAX_SLEEP_S = 0.5


def topic_registry_path() -> str:
    return os.path.join(pa_home(), "telegram-topic-names.json")


@contextmanager
def topic_registry_lock() -> Iterator[None]:
    """Acquire the shared topic-registry mutex; release on exit (never throws
    on release). Same mechanics as route_queue_lock: a >stale-window-old lock
    directory is a dead holder's leftover and is stolen; a live holder is
    waited on for the retry budget, then the caller FAILS — an unguarded
    read-modify-write is exactly the silent lost update the mutex exists to
    prevent, so there is no unlocked fallback."""
    lock_dir = topic_registry_path() + ".lock"
    sleep_s = TOPIC_REGISTRY_LOCK_MIN_SLEEP_S
    attempts = 0
    while True:
        try:
            os.mkdir(lock_dir)
            break  # acquired
        except (FileExistsError, PermissionError) as refusal:
            age_ms = _refused_lock_age_ms(lock_dir, refusal)
            held = age_ms is not None  # None: released between mkdir and stat — retry now
            if held and age_ms > TOPIC_REGISTRY_LOCK_STALE_MS:
                shutil.rmtree(lock_dir, ignore_errors=True)  # dead holder: steal
                held = False
            if held:
                if attempts >= TOPIC_REGISTRY_LOCK_RETRIES:
                    fail("topic registry is locked by another writer (live lock held past "
                         f"{TOPIC_REGISTRY_LOCK_RETRIES} retries); not writing unguarded — rerun "
                         "this command once the other writer finishes")
                time.sleep(sleep_s)
                sleep_s = min(sleep_s * 2, TOPIC_REGISTRY_LOCK_MAX_SLEEP_S)
            # Vanish/steal paths retry immediately, but every path counts: a
            # hard ceiling stops a pathological acquire/vanish cycle from
            # spinning forever — falling through UNLOCKED (the alternative)
            # is the exact silent loss this mutex exists to prevent.
            attempts += 1
            if attempts > TOPIC_REGISTRY_LOCK_RETRIES * 3:
                fail("topic registry lock kept racing (vanished/stale repeatedly); "
                     "not writing unguarded — rerun this command")
    try:
        yield
    finally:
        try:
            os.rmdir(lock_dir)
        except OSError:
            pass  # stolen by a stale-check or already gone


def mint_pwa_lane(name: str, description: str) -> tuple[str, int]:
    """Mint (or reuse) a pwa conversation lane: a `0_<seq>` registry entry —
    no Telegram call, no token (2026-09-25 channel wave W1, twin of pa's
    mintConversation pwa arm). ONE lock section covers strict-parse →
    same-name check → seq allocation → write: allocation never writes onto a
    file it could not parse, and the registry's tolerant read is for reader
    paths only, never here. Returns ('formed', seq) on mint or ('reused',
    existing_seq) on a case-insensitive name match (description backfilled
    in place when the match lacked one)."""
    if not isinstance(name, str) or not name.strip():
        fail("mint_pwa_lane requires a non-blank lane name")
    path = os.path.join(pa_home(), "telegram-topic-names.json")
    with topic_registry_lock():
        registry = _load_topic_registry_strict("pwa mint")
        chat = registry.get("0", {})
        if not isinstance(chat, dict):
            fail("topics file malformed inside pwa mint: chat '0' is not an object")
        existing = existing_thread_for_name(registry, "0", name)
        if existing is not None:
            if description:
                # Backfill only — same never-overwrite rule pa's
                # backfillDescription applies: a falsy incoming description
                # writes nothing, and a truthy one fills only an
                # absent-or-empty description.
                key = str(existing)
                entry = chat.get(key)
                changed = False
                if isinstance(entry, dict) and not entry.get("description"):
                    entry["description"] = description
                    changed = True
                elif isinstance(entry, str):
                    chat[key] = {"name": entry, "description": description,
                                 "channel": "pwa"}
                    changed = True
                if changed:
                    tmp = path + ".tmp"
                    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                        json.dump(registry, fh, indent=2, ensure_ascii=False)
                    os.replace(tmp, path)
            return ("reused", existing)
        int_keys = []
        for thread_str in chat:
            try:
                int_keys.append(int(thread_str))
            except (TypeError, ValueError):
                continue
        seq = max(int_keys) + 1 if int_keys else 0
        # description rides verbatim per the pinned python entry shape
        # (register_new_topic's uniform {"name","description","channel"} —
        # the TS twin's omit-when-falsy is its own spec pin).
        chat[str(seq)] = {"name": name, "description": description,
                          "channel": "pwa"}
        registry["0"] = chat
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(registry, fh, indent=2, ensure_ascii=False)
        os.replace(tmp, path)
    return ("formed", seq)


def form_topic_target(source_text: str,
                      preferred_name: str | None = None,
                      task_id: str = "") -> tuple[str, int, str, str]:
    """The no-fit decision's outcome (telegram-elimination wave, 2026-11-14):
    mints PWA LANES ONLY — a `0_<seq>` registry lane; the createForumTopic
    placement arm is deleted. Returns (status, thread_id, name, reason):
      ('formed', <new seq>, <name>, <why no existing match>) — lane minted
        and registered with a purpose description (setup-topics-style
        tmp+rename inside the registry lock);
      ('reused', <existing seq>, <name>, '') — a lane with that name already
        exists; the task joins it (description backfilled if absent);
      ('failed', -1, '', <note>) — fall back to the caller's bucket.
    'failed' is the NORMAL degradation outcome, never an exception path:
    placement must not regress because formation can't run. A pwa lane mint
    cannot fail for want of a transport: no token, no API call — allocation
    is one registry-lock section.
    `preferred_name` is the caller's --topic-name and is REQUIRED (2026-09-24
    mint guard): a mint with no name, or with one that fails
    validate_topic_name, is refused outright — the deterministic
    transcript-derivation fallback minted fragment topics from utterance
    fragments ("Don't Still Looks Same Refreshed Page")."""
    if preferred_name is None:
        return ("failed", -1, "", "--create-topic requires a valid --topic-name")
    if not validate_topic_name(preferred_name):
        return ("failed", -1, "",
                f"invalid --topic-name {preferred_name!r}; "
                f"--create-topic requires a valid --topic-name")
    name = preferred_name
    description = derive_topic_description(source_text)
    if read_mint_policy(pa_home()) == "fixed":
        existing_lane = existing_thread_for_name(load_topic_registry(), "0", name)
        if existing_lane is not None:
            return ("reused", existing_lane, name, "")
        emit_proposal(0, name, "route_task --create-topic", task_id)
        return ("failed", -1, name,
                f"mint policy fixed: filed to bucket (proposed area: {name})")
    # A pwa lane mint cannot fail for want of a transport: no token, no
    # API call — allocation is one registry-lock section. The same-name
    # check runs inside mint_pwa_lane on chat '0' (the pwa lane space).
    status, lane_seq = mint_pwa_lane(name, description)
    if status == "reused":
        return ("reused", lane_seq, name, "")
    return ("formed", lane_seq, name, "no existing topic matched by name")


def _queue_line(entry: dict) -> str:
    """One serialized queue line; the frozen field order has ONE implementation."""
    ordered = {field: entry[field] for field in QUEUE_FIELDS}
    for field in QUEUE_OPTIONAL_FIELDS:
        if field in entry:
            ordered[field] = entry[field]
    return json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))


def resolve_append_target(chat_id: int, thread_id: int) -> tuple[int, int, str, str | None]:
    """Writer-side demux (channel wave W2 WP-3, twin of bridge-writer.ts's
    resolveQueueTarget): classify `<chat_id>_<thread_id>` via
    resolve_conversation_channel, then map channel → file — pwa goes to
    route-queue-pwa.jsonl, telegram keeps route-queue.jsonl.

    DEAD-TARGET refusal (telegram-residue sweep, 2026-11-17): a target whose
    registry row carries a re-home marker (an explicit `channel: 'telegram'`
    stamp, or `hidden: true` — the WP-C park gate) resolves to telegram only
    because it ESCAPED remap_dead_destination, and route-queue.jsonl is a
    dead write target post-excision: that path FAILS LOUD via fail() — the
    structured {"ok": false} audit note — and the task falls to the caller's
    existing bucket/park machinery (the fallback sweep replays
    routed-but-never-injected rows). The file itself is kept untouched
    (frozen-era artifact). Every non-zero row in the live registry carries a
    marker (79/79 at the 2026-11-17 sweep), so live telegram resolutions are
    exactly this class. An ABSENT-channel legacy row (pre-channel-wave shape,
    no marker — the fixture-world canon for a legitimate target) keeps the
    HEAD-identical passthrough below.

    Demotion (§1.5 D-demote, the literal-false doctrine): when the resolved
    channel's raw config block literally says `enabled: false`, the entry
    demotes to the OTHER channel's `default_conversation` — only when that
    key parses as <chatId>_<threadId>, resolves to the other channel, the
    other channel is not itself disabled, AND the demote TARGET carries no
    re-home marker (demoting into a marker-dead key writes the dead file —
    refused with the unchanged own-file write + [WARN], the existing
    demotion-refused doctrine: never a silent drop, never an invented
    destination). Returns (new_chat_id, new_thread_id, file_path,
    fallback_from) where fallback_from is the ORIGINAL '<chat>_<thread>' key
    — None unless a demotion happened. A channel-resolution failure fails
    toward the incumbent (telegram, HEAD-identical D-guard).
    """
    key = f"{chat_id}_{thread_id}"
    try:
        resolved = resolve_conversation_channel(key)
        channel = resolved["channel"]
    except Exception:
        resolved = None
        channel = "telegram"  # D-guard: fail toward the incumbent
    if channel == "telegram":
        entry = resolved.get("entry") if isinstance(resolved, dict) else None
        marker_dead = (isinstance(entry, dict)
                       and (entry.get("channel") == "telegram"
                            or entry.get("hidden") is True))
        if marker_dead:
            print(f"[WARN] dead telegram route target {key} reached the "
                  f"append demux (escaped remap) — refusing; the entry falls "
                  f"to the caller's bucket/park path", file=sys.stderr)
            fail(f"dead telegram route target {key!r}: route-queue.jsonl is a "
                 f"dead write target post-excision; remap the topic "
                 f"(remap_dead_destination) or pass a live --topic")
    cfg = load_channels_config()
    block = cfg.get(channel) if isinstance(cfg, dict) else None
    if isinstance(block, dict) and block.get("enabled") is False:
        other = "pwa" if channel == "telegram" else "telegram"
        other_block = cfg.get(other)
        demoted = None
        if isinstance(other_block, dict):
            default_key = other_block.get("default_conversation")
            if (isinstance(default_key, str)
                    and re.fullmatch(r"-?\d+_\d+", default_key) is not None
                    and resolve_conversation_channel(default_key)["channel"] == other
                    and other_block.get("enabled") is not False):
                chat_str, sep, thread_str = default_key.rpartition("_")
                # telegram-residue sweep (2026-11-17): demoting INTO a
                # marker-dead key writes the dead telegram queue — refused.
                d_resolved = resolve_conversation_channel(default_key)
                d_entry = d_resolved.get("entry") if isinstance(d_resolved, dict) else None
                d_marker_dead = (isinstance(d_entry, dict)
                                 and (d_entry.get("channel") == "telegram"
                                      or d_entry.get("hidden") is True))
                if not d_marker_dead:
                    demoted = (int(chat_str), int(thread_str))
        if demoted is None:
            print(f"[WARN] channel '{channel}' is disabled and no valid {other} "
                  f"default_conversation fallback — writing entry for {key} "
                  f"unchanged to the {channel} queue", file=sys.stderr)
            return (chat_id, thread_id,
                    route_queue_pwa_path() if channel == "pwa" else route_queue_path(),
                    None)
        demoted_path = (route_queue_pwa_path() if other == "pwa"
                        else route_queue_path())
        return (demoted[0], demoted[1], demoted_path, key)
    return (chat_id, thread_id,
            route_queue_pwa_path() if channel == "pwa" else route_queue_path(),
            None)


def append_route_entry(entry: dict) -> None:
    """Append one queue line in a single write; field order is the contract.

    W2 demux (frozen contract §1.1/§1.5): the (chat_id, thread_id) target's
    channel resolves via the registry — a pwa destination goes to
    route-queue-pwa.jsonl; a re-home-marker telegram target FAILS LOUD (dead
    write target post-excision, telegram-residue sweep 2026-11-17), and a
    literally-disabled channel demotes to the other channel's
    default_conversation with `fallback_from` stamped (a marker-dead demote
    target is refused: unchanged own-file write + [WARN]).
    Runs under the resolved file's shared proper-lockfile mutex (see
    route_queue_lock) — without it the draining process can rename the file
    out from under this append.

    Contract v5: `fallback_from` is stamped ONLY by the demux when a
    demotion happens — a caller-supplied value is dropped with a [WARN]
    (never silently serialized), matching the TS twin where the input type
    makes the field unrepresentable.
    """
    if "fallback_from" in entry:
        # Contract v5: fallback_from is demux-stamped only, never caller-set.
        print("[WARN] caller-supplied fallback_from dropped (demux-stamped "
              f"field): {entry['fallback_from']!r}", file=sys.stderr)
        del entry["fallback_from"]
    chat_id, thread_id, queue_path, fallback_from = resolve_append_target(
        entry["chat_id"], entry["thread_id"])
    entry["chat_id"] = chat_id
    entry["thread_id"] = thread_id
    if fallback_from is not None:
        entry["fallback_from"] = fallback_from
    os.makedirs(os.path.dirname(queue_path), exist_ok=True)
    ensure_queue_file(queue_path)
    with route_queue_lock(queue_path):
        with open(queue_path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(_queue_line(entry) + "\n")


def append_route_entry_once(entry: dict) -> bool:
    """Append unless the queue already carries this (task_id, ref_id) pair.

    The once-dedup behind --self-reroute's idempotent retries: a rerun after a
    lost delivery lands on the no-op path and re-appends through here; a
    further rerun finds the line and skips. Blank or unparsable lines are
    skipped, never fatal. W2: the dedup scan reads the RESOLVED channel file
    under that file's lock (the demux contract — a pwa destination dedups
    against route-queue-pwa.jsonl only); a re-home-marker telegram target
    fails loud before any scan or write (dead write target post-excision).
    Returns True when appended. `fallback_from` is demux-stamped only — a
    caller-supplied value is dropped with a [WARN], same as
    append_route_entry.
    """
    if "fallback_from" in entry:
        print("[WARN] caller-supplied fallback_from dropped (demux-stamped "
              f"field): {entry['fallback_from']!r}", file=sys.stderr)
        del entry["fallback_from"]
    chat_id, thread_id, queue_path, fallback_from = resolve_append_target(
        entry["chat_id"], entry["thread_id"])
    entry["chat_id"] = chat_id
    entry["thread_id"] = thread_id
    if fallback_from is not None:
        entry["fallback_from"] = fallback_from
    os.makedirs(os.path.dirname(queue_path), exist_ok=True)
    ensure_queue_file(queue_path)
    with route_queue_lock(queue_path):
        with open(queue_path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    existing = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if (isinstance(existing, dict)
                        and existing.get("task_id") == entry["task_id"]
                        and existing.get("ref_id") == entry["ref_id"]):
                    return False
        with open(queue_path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(_queue_line(entry) + "\n")
    return True


def write_decision_trace(task: dict, topic_key: str, reason: str,
                         decision: str | None = None) -> None:
    """One decision-trace row via the worker-facing record CLI.

    The trace is the explainability feed, not the routing path: a failure here
    warns on stderr and leaves the (already committed) routing in place.
    `decision` overrides the default "routed to <topic>" wording (--self-reroute
    names the move).
    """
    decisions_py = Path(__file__).resolve().parents[3] / "pa" / "scripts" / "decisions.py"
    row = {
        "source": "skill",
        "skill": "voice-inbox",
        "request_excerpt": task["request_text"],
        "decision": decision if decision is not None else f"routed to {topic_key}",
        "rationale": reason,
    }
    tmp_path = None
    try:
        if not decisions_py.exists():
            raise FileNotFoundError(str(decisions_py))
        fd, tmp_path = tempfile.mkstemp(suffix=".jsonl")
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        proc = subprocess.run(
            [sys.executable, str(decisions_py), "record", "--jsonl", tmp_path],
            capture_output=True, encoding="utf-8", errors="replace", timeout=30,
        )
        stdout = (proc.stdout or "").strip()
        outcome = json.loads(stdout.splitlines()[-1]) if stdout else {}
        if proc.returncode != 0 or not outcome.get("ok"):
            raise RuntimeError(
                f"record rc={proc.returncode}: {stdout} {(proc.stderr or '').strip()}"
            )
    except Exception as exc:  # noqa: BLE001 — the trace must never break a routed task
        print(f"[WARN] decision trace not recorded: {exc}", file=sys.stderr)
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.remove(tmp_path)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Route a voice-inbox task to a conversation topic")
    parser.add_argument("--task", required=True, help="task id (vi-...)")
    parser.add_argument("--topic", required=True, help="target topic key <chatId>_<threadId>")
    parser.add_argument("--reason", required=True, help="one short plain line — where it was sent and why, "
                                                        "in words; no internal ids or codes (AI-230, vi-, tt-, cr-, WP 1), "
                                                        "no file paths, no tool names")
    parser.add_argument("--continues", help="task id of the conversation this task joins")
    parser.add_argument("--title", help="short noun phrase naming what this conversation is "
                                        "about (<=60 chars); written only when no title is "
                                        "stored yet (AI-222 D4)")
    parser.add_argument("--channel", choices=("telegram", "pwa"),
                        help="channel to mint the new lane on (only with "
                             "--create-topic; default: channels.default_mint_channel "
                             "config, else 'pwa'); 'telegram' is no longer a mint "
                             "channel — it refuses the mint to --topic")
    parser.add_argument("--topic-name", help="Title-Case noun phrase naming the minted topic "
                                            "(1-5 words, <=40 chars, no sentence punctuation); "
                                            "only with --create-topic and REQUIRED there — "
                                            "absent or invalid names refuse the mint and the "
                                            "task falls back to --topic")
    parser.add_argument("--create-topic", action="store_true",
                        help="no existing bucket fits (the CALLER decides this): form a topic "
                             "named by --topic-name instead of routing to --topic "
                             "(root tasks only — a continuation never mints; on any refusal "
                             "or failure --topic is used with a reason note)")
    parser.add_argument("--reroute", action="store_true",
                        help="explicitly override a skill conversation's home topic")
    parser.add_argument("--self-reroute", action="store_true",
                        help="move this RUNNING task to --topic and continue there "
                             "(state and worker identity are kept; the destination topic "
                             "receives the routing injection; a same-topic call is a no-op "
                             "redelivery)")
    parser.add_argument("--decision-json",
                        help="the routing brain's decision for this task (JSON; phase-B spec "
                             "§2.2) — carried on the route line so the destination does not "
                             "ask again; never valid with --self-reroute")
    parser.add_argument("--router-decline", choices=ROUTER_DECLINE_CAUSES,
                        help="WHY the routing brain produced no judgment and the floor placed "
                             "this task (router-decline logging, 2026-10-16) — recorded on the "
                             "tasks.router_decline column (schema v21) in the SAME transition "
                             "as --reason; absent when a judgment was made; never valid with "
                             "--self-reroute")
    parser.add_argument("--close-call", action="store_true", default=False,
                        help="a close-call brain-join placed as a NEW conversation (2026-10-25 "
                             "routing-placement-fix: D2): the task is routed to the join topic but "
                             "conversation_id is NOT rebound to the target's conversation")
    parser.add_argument("--resume-answer", choices=("resume", "fresh"),
                        help="the intake brain's resume/fresh answer for a continuation turn "
                             "(routing-brain-owns-dispatch, 2026-10-19) — carried on the route "
                             "line as the entry's 'resume' key (contract v7; never on steer "
                             "entries) so the destination's continuation applies the answer; "
                             "never valid with --self-reroute")
    args = parser.parse_args(normalize_argv(argv))

    if args.title is not None and not args.title.strip():
        parser.error("--title must not be empty")
    if args.create_topic and args.continues:
        parser.error("--create-topic cannot be combined with --continues "
                     "(a task merging into an existing conversation must not mint a topic)")
    if args.topic_name is not None and not args.create_topic:
        parser.error("--topic-name is only valid with --create-topic")
    if args.channel is not None and not args.create_topic:
        parser.error("--channel is only valid with --create-topic")
    if args.self_reroute:
        for flag, value in (("--continues", args.continues),
                            ("--create-topic", args.create_topic),
                            ("--topic-name", args.topic_name),
                            ("--title", args.title),
                            ("--reroute", args.reroute),
                            ("--decision-json", args.decision_json),
                            ("--router-decline", args.router_decline),
                            ("--close-call", args.close_call),
                            ("--resume-answer", args.resume_answer)):
            if value:
                parser.error(f"--self-reroute cannot be combined with {flag}")

    decision = (parse_decision_json(args.decision_json, parser)
                if args.decision_json is not None else None)

    steer_mode = ""
    steer_outcome = "not-requested"
    steer_reason = None
    briefing = ""
    effective_topic = args.topic
    reason = args.reason
    formed_name: str | None = None
    # Supersede-unify (2026-11-12 incident): set when the join below inherits
    # the re-send chain's conversation instead of the reply anchor. Defined at
    # function scope — the join path is conditional, the payload
    # reader is not.
    unified_from: str | None = None

    # The ledger precondition is checked first: a server that never started is
    # the more fundamental failure, whatever else is wrong with the request.
    conn = open_ledger()
    chat_id, thread_id = resolve_topic(args.topic)
    # WP-B dead-destination remap (telegram-rehome wave, 2026-11-16): a
    # --topic naming a dead registry row (incident vi-51d188bc3d73: a
    # telegram-stamped row whose queue file has no consumer) re-places onto
    # its live pwa successor before any target seam consumes the ids — the
    # ledger routed_to, the queue-entry ids, the decision trace and the
    # --self-reroute new_key below all follow. The mint path later assigns
    # live chat-`0` keys where the remap is a no-op, so this only sticks
    # while effective_topic still names the caller's own --topic.
    remapped_topic = remap_dead_destination(args.topic)
    if remapped_topic != args.topic and effective_topic == args.topic:
        r_chat, _, r_thread = remapped_topic.rpartition("_")
        chat_id, thread_id = int(r_chat), int(r_thread)
        effective_topic = remapped_topic
        print(f"[INFO] dead topic {args.topic} re-placed to successor "
              f"{remapped_topic}", file=sys.stderr)
    if args.self_reroute:
        # Mid-task self-reroute (2026-09-25): move a RUNNING task's topic and
        # continue there. Never transition_task — state stays running and the
        # worker_* columns stay byte-identical (entering routed via
        # transition_task would clear the worker identity). The CAS UPDATE
        # carries the old routed_to in its WHERE; the root home follows for
        # skill-rooted conversations. Mirrors the normal path's discipline:
        # reads that gate writes happen inside begin_immediate; the queue
        # append and trace happen after the connection closes.
        new_key = f"{chat_id}_{thread_id}"
        try:
            with conn:
                begin_immediate(conn)
                row = conn.execute(
                    "SELECT * FROM tasks WHERE task_id = ?", (args.task,)
                ).fetchone()
                if row is None:
                    fail(f"task not found: {args.task}")
                task = dict(row)
                # WP-7 (member-tenant leak fence): the role-conditional slots
                # (requester frame, member wording) key on the task's tenant
                # role — resolved while the ledger is open, used at the render
                # below.
                tenant_role = tenant_role_for(conn, task["tenant_id"])
                role_slot_kwargs = injection_slots_for_role(tenant_role, task["tenant_id"])
                # 2026-10-25 feedback-turn contract: a reroute must not strip a
                # feedback turn's contract — byte-parity with the API reroute
                # path (rerouteHandler → buildTargetInjectionTextWithBriefing),
                # which renders the same framing + work_contract for the same
                # task row. Only the turn that CARRIED the marker routes as a
                # feedback turn (2026-11-24: effective_feedback_about — an
                # inherited follow-up routes as a normal turn); an unmarked
                # feedback-shaped request carries the bare contract.
                fork_from_r = forked_from_of(conn, task)
                fb_about_r = effective_feedback_about(task)
                if fork_from_r:
                    # A reroute must not strip a fork's framing (parity with
                    # the API reroute). The hand-off carries no parent
                    # briefing, so the parent's lookup line rides inside it.
                    reroute_framing = (build_fork_framing(
                        fork_from_r,
                        fork_parent_title(conn, task["tenant_id"], fork_from_r),
                        _briefing_lookup_line(
                            fork_from_r, ledger_path().replace("\\", "/"),
                            role=tenant_role, tenant_id=task["tenant_id"]))
                        + " " + FORK_TURN_CONTRACT)
                elif fb_about_r:
                    rr_level, _rr_conv, rr_title = _resolve_feedback_about(
                        conn, task["tenant_id"], fb_about_r)
                    reroute_framing = (build_feedback_framing(fb_about_r, rr_title, rr_level)
                                       + " " + FEEDBACK_TURN_CONTRACT)
                elif is_feedback_shaped_text(task["request_text"]):
                    reroute_framing = FEEDBACK_TURN_CONTRACT
                else:
                    reroute_framing = ""
                if task["state"] == "awaiting_input":
                    fail(f"task {args.task} is awaiting_input; it is waiting on the operator's answer — withdraw the question (task_input.py cancel --task {args.task}) or wait for the answer, then --self-reroute")
                if task["state"] != "running":
                    fail(f"task {args.task} is {task['state']}; --self-reroute moves a running task only")
                old_key = (task["routed_to"] or "").strip()
                if not old_key:
                    fail(f"task {args.task} is running with no topic yet; route it normally (route_task.py without --self-reroute)")
                # Member gates (verifier 2026-11-23): a member-class task is
                # never filed into another account's topic. The worker prompt
                # invites a self-reroute, so this deterministic refusal (keyed
                # on the LEDGER role, fail-closed to member) is the fence.
                # Account-isolation WP-9 (C35 narrowing, 2026-11-26): the
                # refusal now covers only keys she does not own — her inbox
                # and her own registry rows pass (ownership_allows); the
                # fail() text stays byte-identical. For an OPERATOR task the
                # disallowed target is instead re-placed onto the inbox key
                # (never an error): new_key, chat_id and thread_id reassign
                # together so the CAS UPDATE, the root-follow UPDATE and the
                # queue append all consume the enforced key — then the
                # existing same-topic test below runs.
                if (new_key != old_key and tenant_role != "operator"
                        and not topic_ownership.ownership_allows(
                            new_key, tenant_role, task["tenant_id"], pa_home())):
                    fail("This request stays in this account's inbox and can't be moved to another topic.")
                if tenant_role == "operator":
                    new_key, _, _ownership_retargeted = \
                        topic_ownership.enforce_topic_ownership(
                            new_key, "", tenant_role, task["tenant_id"], pa_home())
                    if _ownership_retargeted:
                        o_chat, _, o_thread = new_key.rpartition("_")
                        chat_id, thread_id = int(o_chat), int(o_thread)

                # F1 gate input (2026-10-19 context-block wave): a self-reroute
                # of a task whose conversation has prior turns is a
                # CONTINUATION — its entry must carry the briefing head, and
                # the composed-entry check below refuses the route loudly if a
                # composition path ever drops it again.
                continuation_has_history = conn.execute(
                    "SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ?"
                    " AND task_id != ? LIMIT 1",
                    (task["tenant_id"], task["conversation_id"], args.task)
                ).fetchone() is not None

                root_moved = False
                if new_key == old_key:
                    # Same-topic no-op (D7): no ledger write, no event. The
                    # hand-off entry is REDELIVERED (not re-created) when a
                    # move history exists; without one this is caller
                    # confusion, not a delivery.
                    moved = False
                    ref_id = None
                    reason = None
                    ev = conn.execute(
                        "SELECT ref_id, payload_json FROM events WHERE task_id = ?"
                        " AND kind = 'task.rerouted' ORDER BY event_id DESC LIMIT 1",
                        (args.task,)
                    ).fetchone()
                    payload = json.loads(ev["payload_json"]) if ev is not None else None
                    if payload is not None and payload.get("to") == new_key:
                        ref_id = ev["ref_id"]
                        reason = payload["reason"]
                        attachments_segment = build_attachments_segment(
                            attachments_display_paths(
                                os.path.join(pa_home(), "voice-inbox", "files", args.task)
                            ),
                        role=tenant_role)
                        # Clamp reserve (2026-11-03 red8): no prior turns →
                        # no briefing will render, so reserve nothing.
                        clamp_floor = (conversation_briefing_floor(
                            task["conversation_id"], ledger_path().replace("\\", "/"),
                            role=tenant_role, tenant_id=task["tenant_id"])
                            if continuation_has_history else 0)
                        base, route_request_text = build_route_base(
                            args.task, reason, task["request_text"], repo_root(),
                            reroute_framing, attachments_segment,
                            build_device_segment(
                                task["device_os"], task["device_install"],
                                task["device_timezone"], task["device_locale"],
                                role=tenant_role),
                            conversation_id=task["conversation_id"],
                            ledger_path_str=ledger_path().replace("\\", "/"),
                            floor=clamp_floor,
                            role=tenant_role, tenant_id=task["tenant_id"])
                        # F1 (2026-10-19): the gate keys on the briefing
                        # builder's REAL floor, not CONVERSATION_BRIEFING_MIN —
                        # a budget between the two passed the old gate while
                        # the builder returned '' (the WP-2 delta's own lesson,
                        # now applied to the gate itself).
                        floor = conversation_briefing_floor(
                            task["conversation_id"], ledger_path().replace("\\", "/"),
                            role=tenant_role, tenant_id=task["tenant_id"])
                        budget = min(CONVERSATION_BRIEFING_MAX,
                                     route_text_max_for_framing(reroute_framing) - len(base))
                        if budget < floor and attachments_segment:
                            # WP-2 degenerate base: drop the attachments
                            # segment so the briefing block can ride.
                            attachments_segment = ""
                            base, route_request_text = build_route_base(
                                args.task, reason, task["request_text"], repo_root(),
                                reroute_framing, "",
                                build_device_segment(
                                    task["device_os"], task["device_install"],
                                    task["device_timezone"], task["device_locale"],
                                    role=tenant_role),
                                conversation_id=task["conversation_id"],
                                ledger_path_str=ledger_path().replace("\\", "/"),
                                floor=clamp_floor,
                                role=tenant_role, tenant_id=task["tenant_id"])
                            budget = min(CONVERSATION_BRIEFING_MAX,
                                         route_text_max_for_framing(reroute_framing) - len(base))
                        briefing = build_conversation_briefing(
                            conn, task["tenant_id"], task["conversation_id"], args.task,
                            ledger_path().replace("\\", "/"), budget, role=tenant_role
                        ) if budget >= floor else ""
                else:
                    moved = True
                    reason = (f"{args.reason} (task moved here mid-task — continue the "
                              "running work, do not start over)")
                    ts = now_iso()
                    cursor = conn.execute(
                        "UPDATE tasks SET routed_to = ?, routing_reason = ?, updated_at = ?"
                        " WHERE task_id = ? AND tenant_id = ?"
                        " AND state = 'running' AND routed_to = ?",
                        (new_key, reason, ts, args.task, task["tenant_id"], old_key))
                    if cursor.rowcount != 1:
                        fail(f"task {args.task} changed state or topic concurrently; "
                             "re-read it and retry")
                    if task["conversation_id"] != args.task:
                        root = conn.execute(
                            "SELECT routed_to FROM tasks WHERE task_id = ? AND tenant_id = ?",
                            (task["conversation_id"], task["tenant_id"])
                        ).fetchone()
                        if (root is not None and root["routed_to"]
                                and root["routed_to"] != new_key):
                            conn.execute(
                                "UPDATE tasks SET routed_to = ?, updated_at = ?"
                                " WHERE task_id = ? AND tenant_id = ?",
                                (new_key, ts, task["conversation_id"], task["tenant_id"]))
                            root_moved = True
                    ref_id = make_ref_id()
                    conn.execute(
                        "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (task["tenant_id"], args.task, ref_id, "task.rerouted", None,
                         json.dumps({"from": old_key, "to": new_key, "reason": reason,
                                     "conversation_id": task["conversation_id"]},
                                    ensure_ascii=False), ts))
                    attachments_segment = build_attachments_segment(
                        attachments_display_paths(
                            os.path.join(pa_home(), "voice-inbox", "files", args.task)
                        ),
                    role=tenant_role)
                    base, route_request_text = build_route_base(
                        args.task, reason, task["request_text"], repo_root(),
                        reroute_framing, attachments_segment,
                        build_device_segment(
                            task["device_os"], task["device_install"],
                            task["device_timezone"], task["device_locale"],
                            role=tenant_role),
                        conversation_id=task["conversation_id"],
                        ledger_path_str=ledger_path().replace("\\", "/"),
                        floor=(conversation_briefing_floor(
                            task["conversation_id"], ledger_path().replace("\\", "/"),
                            role=tenant_role, tenant_id=task["tenant_id"])
                            if continuation_has_history else 0),
                        role=tenant_role, tenant_id=task["tenant_id"])
                    # F1 (2026-10-19): floor-keyed gate — see the same-topic branch.
                    floor = conversation_briefing_floor(
                        task["conversation_id"], ledger_path().replace("\\", "/"),
                        role=tenant_role, tenant_id=task["tenant_id"])
                    budget = min(CONVERSATION_BRIEFING_MAX,
                                 route_text_max_for_framing(reroute_framing) - len(base))
                    if budget < floor and attachments_segment:
                        # WP-2 degenerate base: drop the attachments segment so
                        # the briefing block can ride.
                        attachments_segment = ""
                        base, route_request_text = build_route_base(
                            args.task, reason, task["request_text"], repo_root(),
                            reroute_framing, "",
                            build_device_segment(
                                task["device_os"], task["device_install"],
                                task["device_timezone"], task["device_locale"],
                                role=tenant_role),
                            conversation_id=task["conversation_id"],
                            ledger_path_str=ledger_path().replace("\\", "/"),
                            floor=(conversation_briefing_floor(
                                task["conversation_id"], ledger_path().replace("\\", "/"),
                                role=tenant_role, tenant_id=task["tenant_id"])
                                if continuation_has_history else 0),
                            role=tenant_role, tenant_id=task["tenant_id"])
                        budget = min(CONVERSATION_BRIEFING_MAX,
                                     route_text_max_for_framing(reroute_framing) - len(base))
                    briefing = build_conversation_briefing(
                        conn, task["tenant_id"], task["conversation_id"], args.task,
                        ledger_path().replace("\\", "/"), budget, role=tenant_role
                    ) if budget >= floor else ""
        finally:
            conn.close()

        if not moved and ref_id is None:
            # Same-topic call with no move history: nothing to redeliver.
            emit({"task_id": args.task, "state": "running", "moved": False,
                  "from": old_key, "routed_to": new_key, "queue_append": "none",
                  "conversation_id": task["conversation_id"], "root_moved": False})
            return

        entry = {
            "q_id": "rq-" + secrets.token_hex(6),
            "ts": now_iso(),
            "task_id": args.task,
            "tenant_id": task["tenant_id"],
            "chat_id": chat_id,
            "thread_id": thread_id,
            "text": TARGET_INJECTION_TEMPLATE.format(
                task_id=args.task, reason=render_reason(reason),
                request_text=route_request_text, repo=repo_root(), briefing=briefing,
                framing=reroute_framing, attachments=attachments_segment,
                device_segment=build_device_segment(
                    task["device_os"], task["device_install"],
                    task["device_timezone"], task["device_locale"],
                    role=tenant_role),
                work_contract=work_contract_for_framing(reroute_framing, tenant_role),
                **role_slot_kwargs),
            "ref_id": ref_id,
        }
        # F5 (2026-10-21): a reroute lands in a topic whose session never saw
        # this conversation — no lean payload; the full text is the only safe
        # arm.
        # F1 gate (2026-10-19 context-block wave): a continuation entry MUST
        # carry the briefing head — refuse the route loudly rather than ship a
        # contextless continuation into a fresh headless worker (the verified
        # vi-f297dc3cd5f6 misdirection mechanism). WP3: presence = a full head
        # line for this conversation's own id (spoof-hardened), never the bare
        # literal.
        if continuation_has_history and not carries_own_briefing_head(
                entry["text"], task["conversation_id"]):
            fail(f"route entry for {args.task} continues a conversation with prior turns "
                 "but carries no briefing block")
        appended = append_route_entry_once(entry)
        if moved:
            write_decision_trace(task, new_key, reason,
                                 decision=f"rerouted to {new_key}")
        result = {"task_id": args.task, "state": "running", "moved": moved,
                  "from": old_key, "routed_to": new_key, "ref_id": ref_id,
                  "queue_append": "appended" if appended else "skipped-duplicate",
                  "conversation_id": task["conversation_id"], "root_moved": root_moved}
        if appended:
            result["q_id"] = entry["q_id"]
        emit(result)
        return
    # Home-lane refusal (skill deliverables, 2026-09-21; amendment A-D5 — scoped
    # to skill-rooted conversations only): a reply --continues into a
    # conversation whose ROOT task is a skill deliverable homed to a topic must
    # route back to that home lane; a different --topic refuses unless the
    # caller passed the explicit --reroute opt-out. Plain read on the open
    # conn, BEFORE any topic formation — a refusal after formation would
    # orphan a topic. A same-topic call is a no-op passthrough; non-skill
    # roots keep the old re-placement behaviour (the router legitimately
    # re-topics continuations).
    if args.continues and not args.reroute:
        anchor = conn.execute(
            "SELECT conversation_id, tenant_id FROM tasks WHERE task_id = ?", (args.continues,)
        ).fetchone()
        if anchor is not None:
            # The refusal must not cross the tenant boundary: a --continues
            # naming ANOTHER tenant's task is refused below ("belongs to
            # another tenant") — firing the home-lane rule first would leak
            # that tenant's routed_to and mask the real error. The routing
            # task's own tenant comes from a plain read (its row is loaded
            # inside the transaction further down).
            routing = conn.execute(
                "SELECT tenant_id FROM tasks WHERE task_id = ?", (args.task,)
            ).fetchone()
            # A missing routing task also skips: the transaction's own
            # "task not found" is the more fundamental failure.
            same_tenant = (routing is not None
                           and anchor["tenant_id"] == routing["tenant_id"])
            root = None
            if same_tenant:
                root = conn.execute(
                    "SELECT source, routed_to FROM tasks WHERE task_id = ?",
                    (anchor["conversation_id"],)).fetchone()
            if (root is not None and root["source"] == "skill"
                    and root["routed_to"]
                    and remap_dead_destination(root["routed_to"]) != f"{chat_id}_{thread_id}"):
                fail(f"conversation {anchor['conversation_id']} is a skill "
                     f"deliverable homed to {root['routed_to']}; pass "
                     f"--topic {root['routed_to']} or --reroute to override")
    # Route-stage topic formation reads the task's routing source text with a
    # PLAIN read, before the write transaction: formation (the registry
    # read-modify-write under the topic-registry lock) must never run inside
    # the open ledger transaction.
    if args.create_topic:
        source_row = conn.execute(
            "SELECT transcript, request_text, state, routed_to, conversation_id, tenant_id"
            " FROM tasks WHERE task_id = ?",
            (args.task,)
        ).fetchone()
        # Formation runs BEFORE the write transaction (the createForumTopic
        # HTTPS call must never hold the ledger lock), so the state gate is
        # pre-checked here too: a --create-topic on a task the gate below
        # would refuse (done/failed/cancelled/transcribing) must not mint an
        # orphan topic before the refusal fires.
        if source_row is not None and (
                source_row["state"] in ("received", "routed")
                or (source_row["state"] == "running" and source_row["routed_to"] is None)):
            if source_row["conversation_id"] != args.task:
                # Mint validator (2026-09-24; unified routing brain phase E):
                # a mid-conversation task never mints. Its topic was chosen
                # upstream (pa's placement action: the routing brain or the
                # deterministic floor), so a non-root --create-topic is refused
                # and the task routes to the caller's --topic unchanged. No
                # anchor lookup: picking a continuation's topic is placement,
                # not this script's job.
                reason = (f"{args.reason} (mint refused — task continues an "
                          f"existing conversation)")
            elif tenant_role_for(conn, source_row["tenant_id"]) != "operator":
                # WP-7 mint fence (member-tenant leak fence, 2026-11-18): a
                # member-class caller never mints a topic — topic creation is
                # operator-only for now (the pinned refusal note). The task
                # falls through to the caller's --topic / bucket placement,
                # exactly like a refused formation. Fail-closed: tenant_role_for
                # reads 'member' on a missing row or any ledger fault.
                reason = (f"{args.reason} (mint refused — topic creation is "
                          "operator-only for now)")
            else:
                channels_cfg = load_channels_config()
                mint_channel = resolve_mint_channel(args.channel, channels_cfg)
                if mint_channel is None:
                    refused = (args.channel
                               or channels_cfg.get("default_mint_channel")
                               or "pwa")
                    reason = (f"{args.reason} (channel '{refused}' is disabled — "
                              "mint refused; routed to bucket)")
                else:
                    source_text = (source_row["transcript"] or "").strip() or (source_row["request_text"] or "")
                    status, formed_thread_id, formed_name, detail = form_topic_target(
                        source_text, preferred_name=args.topic_name, task_id=args.task)
                    if status in ("formed", "reused"):
                        reason = (f"formed {formed_name}: {args.reason} ({detail})"
                                  if status == "formed"
                                  else f"existing topic matched: {formed_name}")
                        chat_id = 0
                        effective_topic = f"{chat_id}_{formed_thread_id}"
                        thread_id = formed_thread_id
                    else:
                        reason = f"{args.reason} ({detail})"
                        # A failed path that produced no name returns '' — reset to
                        # None so the title-seeding below never writes an empty
                        # string; a real attempted name still seeds the title.
                        formed_name = formed_name or None
    try:
        with conn:
            begin_immediate(conn)
            task = conn.execute(
                "SELECT * FROM tasks WHERE task_id = ?", (args.task,)
            ).fetchone()
            if task is None:
                fail(f"task not found: {args.task}")
            task = dict(task)
            # WP-7 (member-tenant leak fence): the role-conditional slots
            # (requester frame, member wording) key on the task's tenant role —
            # resolved while the ledger is open, used by every render below.
            tenant_role = tenant_role_for(conn, task["tenant_id"])
            role_slot_kwargs = injection_slots_for_role(tenant_role, task["tenant_id"])
            # The worker-side routing step accepts a fresh (received) task, a
            # re-route of an already-routed one, or (2026-09-17, OD-1) a running
            # task no route ever placed — routed_to NULL means the only worker on
            # it is the inbox router that posted progress too early. The gate is
            # the UPDATE inside transition_task() below, never this read.
            first_routing = (task["state"] == "received"
                             or (task["state"] == "running" and task["routed_to"] is None))

            # --continues (D2, automatic path): the model may only merge into a
            # NON-cancelled conversation — cancel is an explicit operator "stop
            # this" and a model guess must never undo it. The explicit operator
            # create path (routes.ts) allows any conversation, terminal included;
            # this refusal is belt-and-braces for a model naming an id it saw
            # elsewhere.
            conversation_id = task["conversation_id"]
            if args.continues:
                target = conn.execute(
                    "SELECT * FROM tasks WHERE task_id = ?", (args.continues,)
                ).fetchone()
                if target is None:
                    fail(f"continues target not found: {args.continues}")
                target = dict(target)
                if target["tenant_id"] != task["tenant_id"]:
                    fail("continues target belongs to another tenant")
                conv = target["conversation_id"]
                if conv != task["conversation_id"]:
                    newest = conn.execute(
                        "SELECT state FROM tasks WHERE conversation_id = ? AND tenant_id = ?"
                        " ORDER BY created_at DESC, task_id DESC LIMIT 1",
                        (conv, task["tenant_id"]),
                    ).fetchone()
                    if newest is not None and newest["state"] == "cancelled":
                        fail(f"conversation of task {args.continues} was cancelled; not merging")
                # D2 (2026-10-25): a close-call brain-join places as a NEW
                # conversation — conversation_id stays task["conversation_id"].
                if not args.close_call:
                    conversation_id = conv

                # Supersede-unify (2026-11-12 incident): a turn whose words are
                # a rapid re-send of an in-flight ask inherits the CHAIN's
                # conversation, never its independent reply anchor — otherwise
                # each re-send fans out and two turns of one operator ask run
                # in parallel. The anchor's own cancelled-conversation refusal
                # above stands; the inherited conversation gets the same guard
                # (a wholly cancelled conversation is never joined).
                unified_from: str | None = None
                if args.continues and not args.close_call and not args.reroute:
                    sibling = find_supersede_unify_sibling(
                        conn, task["tenant_id"], args.task,
                        task["request_text"], task["created_at"])
                    if sibling is not None:
                        if sibling["conversation_id"] != conversation_id:
                            newest = conn.execute(
                                "SELECT state FROM tasks WHERE conversation_id = ? AND tenant_id = ?"
                                " ORDER BY created_at DESC, task_id DESC LIMIT 1",
                                (sibling["conversation_id"], task["tenant_id"]),
                            ).fetchone()
                            if newest is None or newest["state"] != "cancelled":
                                unified_from = sibling["task_id"]
                                conversation_id = sibling["conversation_id"]
                                placed = resolve_conversation_topic(
                                    conn, task["tenant_id"], conversation_id, args.task)
                                if placed is not None:
                                    # The dispatch follows the conversation: the
                                    # arrival is placed on the chain conversation's
                                    # newest routed topic, not the anchor's. A dead
                                    # inherited key re-places onto its pwa
                                    # successor (WP-B, 2026-11-16).
                                    placed = remap_topic_pair(placed[0], placed[1])
                                    effective_topic = f"{placed[0]}_{placed[1]}"
                                    chat_id, thread_id = placed
                            # Skill-home-lane refusal for the INHERITED
                            # conversation (2026-11-12 verifier finding 2): the
                            # pre-transaction check above covers only the
                            # ANCHOR's root - a redirect into a skill-homed
                            # chain conversation must refuse a re-home the same
                            # way. No formation runs on a --continues route, so
                            # the refusal cannot orphan a topic; fail() inside
                            # the transaction rolls back the (still-empty)
                            # write and exits via its structured contract.
                            root = conn.execute(
                                "SELECT source, routed_to FROM tasks WHERE task_id = ?",
                                (sibling["conversation_id"],)).fetchone()
                            if (root is not None and root["source"] == "skill"
                                    and root["routed_to"]
                                    and remap_dead_destination(root["routed_to"]) != effective_topic):
                                fail(f"conversation {sibling['conversation_id']} is a skill "
                                     f"deliverable homed to {root['routed_to']}; pass "
                                     f"--topic {root['routed_to']} or --reroute to override")
                        else:
                            # Same-conversation re-send (verifier LEG A2): the
                            # anchor conversation already IS the chain
                            # conversation - no redirect is needed, but the
                            # arrival still joins the chain, so it is marked
                            # as a chain join (a verbatim re-send
                            # anchored into the chain conversation itself used
                            # to leave the routed elder standing and run the
                            # ask twice, sequentially). The dispatch follows
                            # the chain's own topic, mirroring the redirect
                            # arm; a RUNNING chain turn is untouched and
                            # rides the normal steer path.
                            unified_from = sibling["task_id"]
                            placed = resolve_conversation_topic(
                                conn, task["tenant_id"], conversation_id, args.task)
                            if placed is not None:
                                placed = remap_topic_pair(placed[0], placed[1])
                                effective_topic = f"{placed[0]}_{placed[1]}"
                                chat_id, thread_id = placed
                            reason = (reason
                                      + " (joined the earlier identical message's conversation)")

                # WP-5 (2026-11-14 replay-lineage incident vi-b54bcd61ec42):
                # a PLAIN join (no unify redirect) took the caller's --topic
                # unconditionally — the incident's routing dispatch passed the
                # GLOBAL DEFAULT it had resolved from a lineage read poisoned
                # by a stale replay, and the operator's re-send landed on the
                # inbox lane instead of the conversation's real topic. A
                # pin-less placement (the caller's topic IS the configured
                # global default) follows the conversation's lineage first
                # (resolve_conversation_topic: the task's own prior routed_to,
                # then the ROOT's). A deliberately-picked --topic is never
                # overridden, and the unify branches above already resolved
                # the same lineage through the same helper (unified_from set).
                if (unified_from is None
                        and read_global_default_topic(pa_home()) == (chat_id, thread_id)):
                    lineage = resolve_conversation_topic(
                        conn, task["tenant_id"], conversation_id, args.task)
                    if lineage is not None:
                        lineage = remap_topic_pair(lineage[0], lineage[1])
                        effective_topic = f"{lineage[0]}_{lineage[1]}"
                        chat_id, thread_id = lineage

            # WP-5: the operator recorded this follow-up as a steer at create
            # time (tasks.steer_mode). This script only WRITES the verb entry —
            # it never resolves the target or picks a branch, because a verdict
            # frozen here goes stale before the bot's drain reads it. The bot
            # re-reads the ledger every poll tick and decides there.
            # v7 (2026-10-19): 'auto' is a valid stored mode too — the client
            # did not pick; the drain's routing-brain ask settles queue vs
            # interrupt later, so the entry composes exactly like a picked one.
            steer_mode = (task["steer_mode"] or "").strip()
            if steer_mode in ("queue", "interrupt", "auto"):
                if not first_routing:
                    steer_outcome = "none"
                    steer_reason = "re-route: steering fires only on first routing"
                else:
                    steer_outcome = "queued"

            framing = ""
            # 2026-11-24 feedback-inherit fix: only the turn that carried the
            # marker (task_id == conversation_id) routes as a feedback turn;
            # an inherited follow-up keeps the standing work contract and is
            # briefed from its OWN conversation.
            fb_about = effective_feedback_about(task)
            briefing_conversation_id = conversation_id
            feedback_default_title: str | None = None
            if fb_about:
                level, target_conv, fb_title = _resolve_feedback_about(
                    conn, task["tenant_id"], fb_about)
                # Fetch target task's request_text for fallback
                target_task_row = conn.execute(
                    "SELECT request_text FROM tasks WHERE task_id = ?", (fb_about,)
                ).fetchone()
                framing = build_feedback_framing(
                    fb_about, fb_title, level) + " " + FEEDBACK_TURN_CONTRACT

                # Compute feedback_default_title for feedback threads
                fb_target_title = (fb_title if fb_title is not None else "").strip()
                if fb_target_title:
                    # "Feedback: " + target title, truncated at word boundary to TITLE_MAX
                    prefix = "Feedback: "
                    max_title_len = TITLE_MAX - len(prefix)
                    if len(fb_target_title) > max_title_len:
                        # Truncate at word boundary
                        truncated = fb_target_title[:max_title_len]
                        truncated = re.sub(r"\s+\S*$", "", truncated)
                        fb_target_title = truncated
                    feedback_default_title = prefix + fb_target_title
                elif target_task_row is not None and target_task_row["request_text"]:
                    # Fallback: "Feedback: " + first 40 chars of request_text (collapsed whitespace)
                    req_text = re.sub(r"\s+", " ", target_task_row["request_text"]).strip()
                    fallback_text = req_text[:40]
                    feedback_default_title = "Feedback: " + fallback_text

                # Feedback is about a prior conversation: brief the worker
                # from THAT conversation's turns so it has the context the
                # feedback is about. The routing topic is NOT changed —
                # feedback can be processed in any topic the caller chooses
                # (the caller's --topic or --create-topic stands). The
                # framing line + briefing carry the link and context; the
                # worker knows what the feedback is about without being on
                # the same topic as the original conversation.
                if target_conv is not None:
                    briefing_conversation_id = target_conv
            # Fork root (schema v30, 2026-12-07): the first turn of a fork is a
            # normal work order briefed from its PARENT conversation.
            fork_from = forked_from_of(conn, task)
            if not framing and fork_from:
                framing = (build_fork_framing(
                    fork_from, fork_parent_title(conn, task["tenant_id"], fork_from))
                    + " " + FORK_TURN_CONTRACT)
                briefing_conversation_id = fork_from
            # WP-3: a chase-shaped turn (no feedback framing in the way — the
            # explicit feedback link is the more specific contract) renders the
            # pinned progress line in the existing {framing} slot; the worker
            # reports status instead of restarting or cancelling anything.
            if not framing and is_feedback_shaped_text(task["request_text"]):
                framing = FEEDBACK_TURN_CONTRACT
            elif not framing and is_status_chase_text(task["request_text"]):
                framing = STATUS_CHASE_FRAMING

            # F1 gate input (2026-10-19 context-block wave): when the briefed
            # conversation has prior turns, the composed entry is a
            # CONTINUATION and must carry the briefing head — asserted on the
            # entry text after composition.
            continuation_has_history = conn.execute(
                "SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ?"
                " AND task_id != ? LIMIT 1",
                (task["tenant_id"], briefing_conversation_id, args.task)
            ).fetchone() is not None

            # Account-isolation WP-9 (SPEC §3.9.6, 2026-11-26): ownership gate
            # at the normal path's routed_to write. A target this task's
            # account does not own is REPLACED by the inbox key — never an
            # error (a refusal would loop the fallback) — and the ids reassign
            # together, so the payload, the queue entry ids,
            # conversation_ran_in_topic and the trace all consume the enforced
            # key.
            effective_topic, reason, _ownership_retargeted = \
                topic_ownership.enforce_topic_ownership(
                    effective_topic, reason, tenant_role, task["tenant_id"], pa_home())
            if _ownership_retargeted:
                o_chat, _, o_thread = effective_topic.rpartition("_")
                chat_id, thread_id = int(o_chat), int(o_thread)

            payload = {"routed_to": effective_topic, "reason": reason}
            # Routing dispatch identity (2026-09-27, routed-ask loopback
            # enforcement): recorded on the task.routed event itself because
            # transition_task() clears tasks.worker_dispatch_id on entry into
            # `routed` — the row carries no post-route trace of who routed
            # it, only the event payload does. Absent when the caller has no
            # PA_WORKER_DISPATCH_ID (e.g. a standalone/manual invocation) —
            # task_complete.py's loopback guard fails open on a missing key,
            # never fabricating an identity it was not given.
            routing_dispatch_id = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip()
            if routing_dispatch_id:
                payload["routed_by_dispatch"] = routing_dispatch_id
            if args.continues:
                payload["continues"] = args.continues
                payload["conversation_id"] = conversation_id
                if unified_from is not None:
                    # Auditable redirect: the join followed the re-send chain's
                    # conversation instead of this turn's reply anchor.
                    payload["supersede_unified_from"] = unified_from
            if steer_mode in ("queue", "interrupt", "auto"):
                payload["steer"] = steer_mode
                payload["steer_conversation"] = conversation_id
                payload["steer_outcome"] = steer_outcome
                if steer_reason is not None:
                    payload["steer_reason"] = steer_reason
            # Entering routed clears the worker identity (transition_task), as
            # ledger.ts transitionTask does. The decline cause rides the SAME
            # transition as the reason (router-decline logging, 2026-10-16) —
            # one row, never half-recorded.
            route_sets = [("routed_to = ?", effective_topic), ("routing_reason = ?", reason),
                          ("conversation_id = ?", conversation_id)]
            if args.router_decline:
                route_sets.append(("router_decline = ?", args.router_decline))
            ref_id, ts = transition_task(
                conn, args.task, "routed", "task.routed", payload,
                sets=route_sets,
                narrow="state IN ('received', 'routed')"
                       " OR (state = 'running' AND routed_to IS NULL)",
                refuse=lambda state: (f"task {args.task} is {state}; routing is valid from "
                                      "received or routed, or from running before any route"))
            # G1 (WP8, 2026-10-21): has this conversation already run in the
            # target topic? Read AFTER the transition (the current task's own
            # routed_to is now the key, which the helper excludes by task_id).
            conversation_ran_here = conversation_ran_in_topic(
                conn, task["tenant_id"], conversation_id, args.task,
                f"{chat_id}_{thread_id}")
            if fb_about and feedback_default_title is not None:
                # Feedback threads: use computed feedback title instead of caller's --title
                set_conversation_meta(conn, conversation_id, task["tenant_id"], ts,
                                      title=feedback_default_title, title_if_absent=True)
            elif args.title:
                set_conversation_meta(conn, conversation_id, task["tenant_id"], ts,
                                      title=args.title, title_if_absent=True)
            elif formed_name is not None:
                # The name derived for formation is a natural initial
                # conversation title even when minting itself failed (the
                # task still landed in the fallback bucket, and the name
                # still describes the work) — same never-overwrite
                # semantics as --title.
                set_conversation_meta(conn, conversation_id, task["tenant_id"], ts,
                                      title=formed_name, title_if_absent=True)

            attachments_segment = build_attachments_segment(
                attachments_display_paths(
                    os.path.join(pa_home(), "voice-inbox", "files", args.task)
                ),
            role=tenant_role)
            # Clamp reserve (2026-11-03 red8): no prior turns → no briefing
            # will render, so reserve nothing (the clamp would otherwise
            # pointer-out even a short request to make room for a briefing
            # that can never exist).
            clamp_floor = (conversation_briefing_floor(
                briefing_conversation_id, ledger_path().replace("\\", "/"),
                role=tenant_role, tenant_id=task["tenant_id"])
                if continuation_has_history else 0)
            base, route_request_text = build_route_base(
                args.task, reason, task["request_text"], repo_root(),
                framing, attachments_segment,
                build_device_segment(
                    task["device_os"], task["device_install"],
                    task["device_timezone"], task["device_locale"],
                    role=tenant_role),
                conversation_id=briefing_conversation_id,
                ledger_path_str=ledger_path().replace("\\", "/"),
                floor=clamp_floor,
                role=tenant_role, tenant_id=task["tenant_id"])
            # F1 (2026-10-19): floor-keyed gate — see the self-reroute branches.
            floor = conversation_briefing_floor(
                briefing_conversation_id, ledger_path().replace("\\", "/"),
                role=tenant_role, tenant_id=task["tenant_id"])
            budget = min(CONVERSATION_BRIEFING_MAX,
                         route_text_max_for_framing(framing) - len(base))
            entry_attachments = attachments_segment
            if budget < floor and entry_attachments:
                # The WP-2 degenerate base (see build_route_base): the fixed
                # overhead alone eats the floor. The established degradation
                # for that corner drops the attachments segment (the steer
                # over-limit branch's pointer render) — do it here too, so the
                # briefing block can ride (F1: never a contextless
                # continuation; attachments stay on disk and in the ledger).
                entry_attachments = ""
                base, route_request_text = build_route_base(
                    args.task, reason, task["request_text"], repo_root(),
                    framing, "",
                    build_device_segment(
                        task["device_os"], task["device_install"],
                        task["device_timezone"], task["device_locale"],
                        role=tenant_role),
                    conversation_id=briefing_conversation_id,
                    ledger_path_str=ledger_path().replace("\\", "/"),
                    floor=clamp_floor,
                    role=tenant_role, tenant_id=task["tenant_id"])
                budget = min(CONVERSATION_BRIEFING_MAX,
                             route_text_max_for_framing(framing) - len(base))
            briefing = build_conversation_briefing(
                conn, task["tenant_id"], briefing_conversation_id, args.task,
                ledger_path().replace("\\", "/"), budget, role=tenant_role
            ) if budget >= floor else ""
            notes_digest = read_notes_digest(
                conn, task["tenant_id"], briefing_conversation_id)
    finally:
        conn.close()

    # The queue entry carries the ALREADY-RESOLVED ids (args.topic resolved
    # pre-transaction; a formed/reused thread_id is minted above). Do NOT
    # re-lookup effective_topic through resolve_topic here: it can fail AFTER
    # the routed commit (a minted topic whose registry write failed), which
    # strands the task as 'routed' with no queue line — delivery lands on ids,
    # never on the registry.
    # Conversation-notes digest: a steer entry never carries it; elsewhere it
    # rides whole or not at all.
    entry_notes = notes_digest if steer_outcome != "queued" else ""
    entry_device_segment = build_device_segment(
        task["device_os"], task["device_install"],
        task["device_timezone"], task["device_locale"],
        role=tenant_role)

    def render_entry_text(digest: str) -> str:
        return TARGET_INJECTION_TEMPLATE.format(
            task_id=args.task, reason=render_reason(reason),
            request_text=route_request_text, repo=repo_root(), briefing=briefing,
            notes_digest=digest,
            framing=framing, attachments=entry_attachments,
            device_segment=entry_device_segment,
            work_contract=work_contract_for_framing(framing, tenant_role),
            **role_slot_kwargs)

    # The text and the lean entry each take or drop the digest on their own
    # limit (spec C11): dropping it from an over-long text never strips it
    # from a lean entry that fits.
    entry_text = render_entry_text(entry_notes)
    if entry_notes and len(entry_text) > route_text_max_for_framing(framing):
        entry_text = render_entry_text("")
    entry = {
        "q_id": "rq-" + secrets.token_hex(6),
        "ts": now_iso(),
        "task_id": args.task,
        "tenant_id": task["tenant_id"],
        "chat_id": chat_id,
        "thread_id": thread_id,
        "text": entry_text,
        "ref_id": ref_id,
    }
    # G1 (WP8, 2026-10-21): a steer targets this conversation's own running
    # work, so it keeps the lean payload. A non-steer entry carries it only
    # when this conversation already ran in the target topic — otherwise the
    # resumed session never saw this conversation and the lean text drops the
    # briefing (the full `text` is the safe arm).
    if steer_outcome == "queued":
        # WP-S1 (2026-11-10): the lean carries the UNCLAMPED request and is held to STEER_ROUTE_TEXT_MAX by build_steer_lean_text, so the capped consumers always admit it; the cold text above is the plain continuation composition.
        entry["lean_text"] = build_steer_lean_text(
            args.task, task["request_text"], repo_root(),
            attachments=entry_attachments,
            device_segment=build_device_segment(
                task["device_os"], task["device_install"],
                task["device_timezone"], task["device_locale"],
                role=tenant_role),
            framing=framing.rstrip())
    elif conversation_ran_here:
        # G3 (WP8, 2026-10-21): the lean request is the UNCLAMPED request —
        # build_route_base's `request_text` input (task["request_text"]),
        # before its briefing-budget clamp. The clamp exists to make room for
        # the briefing, which lean never carries.
        lean_kwargs = dict(
            attachments=entry_attachments,
            device_segment=entry_device_segment,
            framing=framing.rstrip())
        lean = build_lean_entry_text(
            args.task, task["request_text"], repo_root(),
            notes_digest=entry_notes, **lean_kwargs)
        if entry_notes and not pwa_lean_fits(lean):
            lean = build_lean_entry_text(
                args.task, task["request_text"], repo_root(), **lean_kwargs)
        entry["lean_text"] = lean
    # F1 gate (2026-10-19 context-block wave): a continuation entry MUST carry
    # the briefing head — refuse the route loudly rather than ship a
    # contextless continuation into a fresh headless worker (the verified
    # vi-f297dc3cd5f6 misdirection mechanism). WP3: presence = a full head
    # line for the BRIEFED conversation's own id (spoof-hardened), never the
    # bare literal.
    if continuation_has_history and not carries_own_briefing_head(
            entry["text"], briefing_conversation_id):
        fail(f"route entry for {args.task} continues a conversation with prior turns "
             "but carries no briefing block")
    if steer_outcome == "queued":
        entry["kind"] = "steer"
        entry["steer_mode"] = steer_mode
        entry["steer_conversation"] = conversation_id
        # v7 (2026-10-19): a picked mode is an OPERATOR pick — provenance-stamped.
        # 'auto' settles in the drain's routing-brain ask, which writes
        # steer_by 'router' itself; a floor settle writes nothing (ABSENT =
        # degrade, so a steer-provenance review can count both classes).
        if steer_mode in ("queue", "interrupt"):
            entry["steer_by"] = "operator"
    elif decision is not None:
        entry["decision"] = decision
    # v7: the intake brain's resume answer rides only NON-steer entries.
    if steer_outcome != "queued" and args.resume_answer is not None:
        entry["resume"] = args.resume_answer
    append_route_entry(entry)
    write_decision_trace(task, effective_topic, reason)
    emit({"task_id": args.task, "state": "routed", "routed_to": effective_topic,
          "ref_id": ref_id, "q_id": entry["q_id"], "conversation_id": conversation_id,
          "steer_outcome": steer_outcome})


def guarded_main() -> None:
    """2026-10-26 sys-typed-route-escalated: a mangled mid-wave edit of this
    script exited 1 on EVERY typed-route dispatch for ~2 h, and each crash
    rendered only a bare traceback — the typed-route drain captures stdout
    next to the exit code, so the failures carried no diagnosable output.
    Any unhandled exception now renders the standard {"ok": false} line on
    stdout (exception type + message; the full traceback goes to stderr)
    before exiting 1. SystemExit — fail()'s own structured contract — passes
    through untouched."""
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 — the crash itself must stay observable
        traceback.print_exc()
        print(json.dumps({"ok": False,
                          "error": f"unhandled {type(exc).__name__}: {exc}"}))
        raise SystemExit(1) from exc


if __name__ == "__main__":
    guarded_main()
