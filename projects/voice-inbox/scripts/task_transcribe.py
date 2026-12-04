#!/usr/bin/env python3
"""Record a voice transcription result for a voice-inbox task (the write-back step).

Invoked BY the deterministic transcription path — the telegram bot's poll-tick
drain and the pa voice-inbox-fallback job, one shared implementation in
pa/src/lib/voice-inbox-transcribe.ts (2026-09-16). Workers never call it:

    python "<repo>/projects/voice-inbox/scripts/task_transcribe.py" --task vi-x \\
        --transcript "<transcript text>" [--engine <name>]

or, when transcription itself failed:

    python "<repo>/projects/voice-inbox/scripts/task_transcribe.py" --task vi-x \\
        --fail --reason "<why>" [--code too_short]

Deterministic duties only: validate that the task sits in the `transcribing`
stage, then either write the transcript back (state `received`, the request
text becomes the transcript — or, for a voice message typed WITH a caption,
the caption followed by a blank line and then the spoken words; paired
`task.transcribed` event) or move the task
to the terminal `transcribe_failed` with a `task.failed` event. The script
never transcribes audio, never writes the route queue, and never chats —
routing stays a separate route_task.py decision made after the transcript
lands.

`--code` (AI-223, optional, `--fail` only) is a machine-readable failure
classifier appended to the `task.failed` payload alongside the unchanged
`reason` text — `too_short` for a sub-floor/empty/near-silence-artefact
recording, so the PWA can hide it from the list and the triage count instead
of leaving it stuck as an unresolvable "Not placed yet" row. Omitted for any
other failure (a real transcription/infra error the operator should still see).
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
from datetime import datetime, timezone
from pathlib import Path
from typing import NoReturn

# Twin of VOICE_TRANSCRIBING_PLACEHOLDER in src/ledger.ts (pinned by
# src/tests/sync-twins.test.ts). A create-time request_text equal to this
# literal means "voice only, no caption". Kept OUTSIDE the shared ledger
# helper block below — that block's five copies must stay byte-identical.
VOICE_PLACEHOLDER = '(voice recording)'

# The annotation voice comments arrive as ONE stitched WAV carrying one RIFF cue
# point per voice slot. The client writes a placeholder slot line per voice
# annotation ("🎙 your first recording") into the composed request text, and
# the pa side (voice-inbox-transcribe.ts) hands this script the per-slot
# transcripts as a JSON list next to the joined transcript. These three
# constants are the twin of the client's ANN_ORDINALS / ANN_VOICE_SLOT_PREFIX
# / ANN_VOICE_SLOT_SUFFIX in public/annotate-core.js — the pin is
# src/tests/annotation-voice-slots.test.ts. Kept OUTSIDE the shared ledger
# helper block below — that block's five copies must stay byte-identical.
ANN_SLOT_ORDINALS = ('first', 'second', 'third', 'fourth', 'fifth', 'sixth',
                      'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth')
ANN_SLOT_LINE_RE = re.compile(r'^🎙 your (?:' + '|'.join(ANN_SLOT_ORDINALS) + r'|\d+th) recording$')
NOTHING_AUDIBLE = '(nothing audible)'

# Upper bound on the per-slot list: a stitched annotation WAV carries one cue
# point per voice annotation, and a file bigger than this is not ours.
ANN_SEGMENT_MAX = 64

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


def load_segments(path: str) -> list[str] | None:
    """Read the per-slot transcript file (a JSON list of strings).

    Returns the list, or None when the file cannot be used: unreadable file,
    invalid JSON, a payload that is not a list, a non-string item, or more
    than ANN_SEGMENT_MAX items. Every failure prints ONE stderr warning line
    and falls back to the legacy merge — an unusable segments file never
    fails the write-back, and never touches the ledger (this runs before the
    ledger is opened).
    """
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = handle.read()
    except OSError as exc:
        print(f"warning: segments file unreadable ({exc}); using the legacy merge",
              file=sys.stderr)
        return None
    try:
        data = json.loads(raw)
    except ValueError as exc:
        print(f"warning: segments file is not valid JSON ({exc}); using the legacy merge",
              file=sys.stderr)
        return None
    if not isinstance(data, list):
        print("warning: segments file is not a JSON list; using the legacy merge",
              file=sys.stderr)
        return None
    if len(data) > ANN_SEGMENT_MAX:
        print(f"warning: segments file holds {len(data)} items (max {ANN_SEGMENT_MAX}); "
              "using the legacy merge", file=sys.stderr)
        return None
    for item in data:
        if not isinstance(item, str):
            print("warning: segments file holds a non-string item; using the legacy merge",
                  file=sys.stderr)
            return None
    return list(data)


def cleanup_transcript_via_cli(transcript: str) -> tuple[str, dict | None]:
    """Jev-gated cleanup pass (dictation v2, approved 2026-11-05). Best-effort:
    ANY failure returns the raw transcript — cleanup can never block or lose words."""
    if os.environ.get("DICTATION_CLEANUP", "").strip().lower() in ("off", "0", "false"):
        return transcript, None
    repo_root = Path(__file__).resolve().parents[2]
    cli = os.environ.get("DICTATION_CLEANUP_CLI") or str(
        repo_root / "pa" / "dist" / "src" / "lib" / "dictation-cleanup-cli.js")
    if not Path(cli).exists():
        return transcript, None
    node = shutil.which("node")
    if not node:
        return transcript, None
    try:
        proc = subprocess.run(
            [node, cli], input=json.dumps({"text": transcript}),
            capture_output=True, text=True, timeout=15)
        if proc.returncode != 0:
            return transcript, None
        out = json.loads(proc.stdout)
        cleaned = out.get("text")
        if not isinstance(cleaned, str) or not cleaned.strip():
            return transcript, None
        return cleaned, out.get("note") if isinstance(out.get("note"), dict) else None
    except Exception:
        return transcript, None


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Record a voice transcription result for a voice-inbox task")
    parser.add_argument("--task", required=True, help="task id (vi-...)")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--transcript", help="the transcribed text")
    group.add_argument("--fail", action="store_true",
                       help="record that the transcription failed")
    parser.add_argument("--engine", help="transcription engine name (success path)")
    parser.add_argument("--reason", help="failure reason (required with --fail)")
    parser.add_argument("--code", help="machine-readable failure code, e.g. too_short "
                                        "(optional, --fail only)")
    parser.add_argument("--segments-file", help="per-slot transcripts as a JSON list of "
                                                 "strings, one per voice slot "
                                                 "(optional, --transcript only)")
    args = parser.parse_args(normalize_argv(argv))

    if args.fail and not args.reason:
        parser.error("--reason is required with --fail")
    if args.code and not args.fail:
        parser.error("--code is only valid with --fail")
    if args.segments_file and not args.transcript:
        parser.error("--segments-file is only valid with --transcript")

    # The segments file is read and validated BEFORE the ledger is opened: an
    # unusable file must never touch the ledger, and it is never a failure —
    # it degrades to the legacy merge with one stderr warning.
    segments = load_segments(args.segments_file) if args.segments_file else None

    # The ledger precondition is checked first: a server that never started is
    # the more fundamental failure, whatever else is wrong with the request.
    conn = open_ledger()
    try:
        with conn:
            # The transcribing stage is the only legal source: the transcript
            # write-back IS the transcribing stage's success outcome. The gate is
            # transition_task's UPDATE predicate (thread lifecycle, 2026-09-17).
            refuse = (lambda state: f"task {args.task} is {state}; "
                      "transcription write-back is valid only from transcribing")
            if args.fail:
                # AI-223: reason text is unchanged; code is an optional,
                # machine-readable classifier appended LAST (existing keys
                # first) so the PWA can hide a too_short recording from the
                # list/triage count without parsing the reason string.
                fail_payload: dict[str, object] = {"reason": args.reason}
                if args.code:
                    fail_payload["code"] = args.code
                ref_id, _ts = transition_task(
                    conn, args.task, "transcribe_failed", "task.failed", fail_payload,
                    refuse=refuse)
                state = "transcribe_failed"
            else:
                transcript = args.transcript
                if not transcript.strip():
                    fail("transcript must be a non-empty string")
                # Capture raw transcript first — the transcript column must stay the
                # immutable raw ASR; only request_text receives cleaned text.
                raw_transcript = transcript
                if segments is None:
                    transcript, cleanup_note = cleanup_transcript_via_cli(transcript)
                    if cleanup_note is not None:
                        print(f"cleanup: {json.dumps(cleanup_note, ensure_ascii=False)}", file=sys.stderr)
                payload = {"chars": len(transcript)}
                if args.engine:
                    payload["engine"] = args.engine[:60]
                # Voice with caption: a text part that rode WITH the audio is the
                # operator's caption, and it is what createTask stored in
                # request_text. The write-back APPENDS the spoken words after it
                # (blank-line join, no divider); a voice-only task — the
                # placeholder literal or an empty string — becomes the transcript
                # alone. `transcript` stays the immutable raw ASR. The merge reads
                # INSIDE the write transaction (begin_immediate no-ops once
                # transition_task has taken it), so the value written can never be
                # one another writer changed in between; transition_task's `sets`
                # carries exactly one value per fragment (its UPDATE predicate
                # stays the gate), hence the join happens here, not as a SQL CASE.
                begin_immediate(conn)
                prior = conn.execute(
                    "SELECT request_text FROM tasks WHERE task_id = ?", (args.task,)
                ).fetchone()
                prior_text = "" if prior is None or prior[0] is None else str(prior[0])
                caption = "" if prior_text in ("", VOICE_PLACEHOLDER) else prior_text
                merged_request_text = (
                    transcript if not caption.strip()
                    else f"{caption}\n\n{transcript}")
                if segments is not None:
                    # Segmented mode: the caption's placeholder slot lines
                    # ("🎙 your first recording") are replaced IN ORDER by the
                    # per-slot transcripts, so each transcript lands under the
                    # quote it is about and every other line survives
                    # untouched. The caption is CRLF-normalised first (the
                    # browser's multipart form sends CRLF); the legacy merge
                    # above keeps the caption bytes verbatim. A slot whose
                    # transcript is blank says NOTHING_AUDIBLE — a silent
                    # recording is a fact, not an empty line.
                    slot_caption = "" if not caption else caption.replace("\r\n", "\n")
                    lines = slot_caption.split("\n")
                    slot_indexes = [index for index, line in enumerate(lines)
                                    if ANN_SLOT_LINE_RE.match(line)]
                    if slot_indexes and len(slot_indexes) == len(segments):
                        for k, index in enumerate(slot_indexes):
                            text = " ".join(segments[k].split())
                            # Per-slot dictation cleanup (dictation v2 rail, NN1
                            # WP-C): the same best-effort call the legacy path
                            # makes — ANY failure returns the raw slot text, so
                            # a slot is never lost or blocked. The transcript
                            # column keeps the raw ASR either way.
                            text, cleanup_note = cleanup_transcript_via_cli(text)
                            if cleanup_note is not None:
                                print(f"cleanup: {json.dumps(cleanup_note, ensure_ascii=False)}",
                                      file=sys.stderr)
                            lines[index] = "🎙 " + (text if text else NOTHING_AUDIBLE)
                        merged_request_text = "\n".join(lines)
                    else:
                        print(f"warning: segment count mismatch ({len(slot_indexes)} slot "
                              f"lines, {len(segments)} segments); using the legacy merge",
                              file=sys.stderr)
                elif caption:
                    slot_caption = caption.replace("\r\n", "\n")
                    lines = slot_caption.split("\n")
                    slot_indexes = [index for index, line in enumerate(lines)
                                    if ANN_SLOT_LINE_RE.match(line)]
                    if len(slot_indexes) == 1:
                        text = " ".join(transcript.split())
                        clean_voice = text if text else NOTHING_AUDIBLE
                        non_empty = [line for line in lines if line.strip()]
                        if len(non_empty) == 1:
                            merged_request_text = clean_voice
                        else:
                            lines[slot_indexes[0]] = "🎙 " + clean_voice
                            merged_request_text = "\n".join(lines)
                ref_id, _ts = transition_task(
                    conn, args.task, "received", "task.transcribed", payload,
                    sets=[("transcript = ?", raw_transcript),
                          ("request_text = ?", merged_request_text)],
                    refuse=refuse)
                state = "received"
    finally:
        conn.close()

    emit({"task_id": args.task, "state": state, "ref_id": ref_id})


if __name__ == "__main__":
    main()
