#!/usr/bin/env python3
"""Complete a voice-inbox task (the worker-side finish line).

Invoked BY the worker that owns the task, per the route injection text:

    python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task vi-x \\
        --summary "<plain-language result>" [--attach /path/result.png ...]

Fills `result_summary` (and `result_short` when --short is given), moves
the task to `done` (legal from routed and running — an asking task is
refused, since closing it would drop the operator's question) and writes
the paired `task.completed` event with the summary's character count. The
summary is plain-language copy for the operator's timeline and read-aloud;
it is never an answer value. It is never process output either — a routing
receipt, command output or transcript re-paste is refused by the
summary-shape guard below. The script never chats.

Routed-ask loopback guard (2026-09-27): a completion is refused when the
task is `routed` AND the caller is the SAME dispatch that routed it
(identity via `PA_WORKER_DISPATCH_ID`, compared against the routing
dispatch's id recorded on the task's `task.routed` event) — the route
stage must stop after routing; only the destination worker closes. Either
side's identity being absent fails OPEN (no refusal) — only route_task.py
stamps `routed_by_dispatch`; the TS-side `task.routed` writers (the
deterministic fallback's first placement, the routing-retry repair job, the
auth broker, the typed-route action — which forwards the bot's own
`process.env`, carrying no worker dispatch id) do not, so a task routed
through one of those carries no identity and this guard is inert for it —
benign in practice, since none of those callers ever run task_complete.py
under a competing identity.

`--replace-routing-receipt` (--task only) is the override safety net for a
card ALREADY stuck with a routing-receipt closure — the incident shape the
guard above now prevents going forward. Legal only when the task is
`done`, carries a `task.routed` event with a recorded routing dispatch,
was closed by that SAME routing dispatch, and the caller's own dispatch
identity is present and DIFFERENT:

    python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task vi-x \\
        --summary "<the real answer>" --short "<verdict>" --replace-routing-receipt

It replaces `result_summary`/`result_short`/`result_structured` through the
same summary-shape guards a normal completion runs, and writes an audit
event of the SAME `task.completed` kind (`receipt_replaced: true`, the old
`result_short`, the replacing dispatch's id) rather than a new event kind —
`TASK_EVENT_KINDS` is a pinned, byte-synced vocabulary across every copy
(five python `TASK_EVENT_KINDS` lists, `ledger.ts`'s CHECK, `contracts.ts`,
`app.js`'s sync-twin), so adding a bespoke kind here would mean a schema
bump across all of them, for one audit shape — never the pending-ask sweep
or `conversation_meta`, which the original (wrong) closure already settled.
A plain `done -> done` refusal names this flag whenever its conditions
hold. The replacement audit event carries no `closed_by_dispatch` (only
`receipt_replaced`/`old_result_short`/`replaced_by_dispatch`/
`routed_by_dispatch`), so a replace is ONE-SHOT per incident — nothing,
including a second `--replace-routing-receipt`, can replace a replacement;
a wrong correction needs a fresh ledger-level fix, not this flag again.
Because conversation_meta and suggested_items stay untouched,
`--title`/`--recap`/`--next`/`--suggest` would be silently dropped rather
than applied — combined with `--replace-routing-receipt` they are refused
at parse time instead (exit 2, before the ledger is touched).

`--attach <path>` (repeatable) attaches a result artifact — a generated
image, PDF, export — to the finished task. Each file is copied into the
task's attachment directory (``PA_HOME/voice-inbox/files/<task_id>/``)
under the attachments backend's exact rules (src/routes.ts), the SAME copy
semantics as task_blocker_ask.py's screenshot: sanitized basename, a
``result-`` prefix so the name can never collide with the reserved
``audio.*`` recording or the invisible ``tmp-*`` staging prefix, ``-2``/
``-3`` de-conflict on a name collision, staged as ``tmp-*`` first so a
partial copy never registers. The app lists attachments straight from that
directory — the copy IS the registration; nothing else to call. Every
path is checked BEFORE the first copy, so a missing file fails
side-effect-free. A ledger-stage refusal (unknown task, illegal state, a
guard rejection) deliberately keeps the copies — they are the produced
artifacts, visible on the task — and a corrected re-run de-conflicts the
names.

`--create` mints a brand-new completed (or failed) conversation for a
SKILL deliverable — the schema-v17 `source='skill'` row a scheduled skill
writes when its report lands in the inbox as a card (the API never writes
'skill' rows; this script is the only writer):

    python "<repo>/projects/voice-inbox/scripts/task_complete.py" --create \
        --skill daily-mail-brief --title "Mail brief · morning <date>" \
        --short "<the verdict>" --long-file briefing.md \
        [--home-topic -100..._<thread>] [--attach report.pdf] --quiet

The answer body rides `--long "<text>"` or `--long-file <path>` (never
`--summary` — that names the completion mode's field); `--short` is the
card's IN SHORT lead and is required on success. `--home-topic
<chatId>_<threadId>` homes the conversation to a topic (stored on
`routed_to`; replies steer back there per route_task.py's home-lane rule).
`--failed --reason "<why>"` records a failed deliverable instead — failures
always page, so `--quiet` is refused with `--failed` while a success
delivery takes it to arrive silently. A 24h duplicate guard keys on (skill,
title, answer body); `--force` records anyway.

`--part <key>` (with `--task`, turn parts 2026-11-30) publishes one finished item of a running turn WITHOUT closing it: a `task.result_ready` event carrying `part {key, rev, text, title?, for_task?}`, text from `--long`/`--long-file`, optional `--title` (<=200) and `--for <task id>` (a message of the same conversation the part answers). Same text guards as a completion; refused on a terminal task or from a run other than the one stamped on the task; 12 keys / 40 revisions per task; republishing unchanged text writes nothing. Spec: plans/2026-11-30-turn-parts-briefs/SPEC-C.md.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import secrets
import shlex
import shutil
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from typing import NoReturn

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _member_tenant_guard  # noqa: E402  (member-tenant fence, C32)
import topic_ownership  # noqa: E402  (account-isolation §3.9.6: ONE python twin of the ownership rule)
import machine_noise  # noqa: E402  (operator directive 2026-12-06: ONE noise table for the gate and the purge)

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


def join_keep_note_values(argv: list[str]) -> list[str]:
    """`--keep-note <value starting with a single '-'>` -> `--keep-note=<value>`
    so argparse never mistakes a dash-led note for an option. VALUE_FLAGS lives
    in the byte-pinned shared block, so the flag is handled here instead."""
    joined: list[str] = []
    index = 0
    while index < len(argv):
        token = argv[index]
        if (token == "--keep-note" and index + 1 < len(argv)
                and argv[index + 1].startswith("-")
                and not argv[index + 1].startswith("--")):
            joined.append(f"{token}={argv[index + 1]}")
            index += 2
        else:
            joined.append(token)
            index += 1
    return joined


def keep_note_values(raw) -> list[str]:
    """The worker's `--keep-note` hints: line breaks kept, runs of spaces/tabs
    collapsed inside each line, empty lines and empty values dropped, each
    capped at 500 characters (ellipsis on a cut), first 3 kept. Never raises —
    a bad value never refuses the close."""
    notes: list[str] = []
    for value in raw or []:
        try:
            lines = str(value).replace("\r\n", "\n").replace("\r", "\n").split("\n")
            collapsed = (re.sub(r"[^\S\n]+", " ", line).rstrip() for line in lines)
            text = "\n".join(line for line in collapsed if line).strip()
        except Exception:
            continue
        if not text:
            continue
        if len(text) > 500:
            text = text[:499].rstrip() + "\u2026"
        notes.append(text)
    return notes[:3]


# ---------------------------------------------------------------------------
# Secret leak guard (2026-11-09): before any ledger write, scan the answer
# texts for any saved password/secret from the credential vault. If any vault
# value appears as a substring, refuse the completion with a clear message
# directing the operator to the Passwords page. This prevents accidental
# leakage of credentials into chat/answers.
#
# The vault script is resolved from this file's location: <repo>/pa/scripts/
# credential_vault.py. Interpreter is sys.executable. 15s timeout.
# Test seam: env PA_VAULT_VALUES_CMD — if set, run that command line
# (shlex-split, no shell) and parse its stdout as the JSON array, so tests
# never touch the real vault.
# Fail OPEN: missing script, timeout, non-zero exit, or non-JSON output all
# produce one stderr warning line and NO refusal.
# ---------------------------------------------------------------------------
VAULT_VALUES_TIMEOUT = 15.0
REFUSAL_MESSAGE = ("refused: the answer contains a saved password. Never show "
                   "passwords in answers — say it is on the Passwords page in Settings.")


def _read_text_best_effort(path: str) -> str | None:
    """A file the completion will persist, read for the guard only. An
    unreadable file is not the guard's to report — the real read later fails
    loudly on its own."""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return None


def _json_strings(node) -> list[str]:
    """Every string (keys and values) inside a parsed JSON document, so a
    secret that the file spells with JSON escapes is still seen decoded."""
    out: list[str] = []
    stack = [node]
    while stack:
        x = stack.pop()
        if isinstance(x, str):
            out.append(x)
        elif isinstance(x, dict):
            stack.extend(x.keys())
            stack.extend(x.values())
        elif isinstance(x, list):
            stack.extend(x)
    return out


def _collect_answer_texts(args: argparse.Namespace) -> list[str]:
    """Every operator-visible text this run can persist: --summary, --short,
    --recap, --next, --title, --suggest, --long, the --long-file body, the
    --structured file (raw and every decoded JSON string), --reason (a failed
    card's reason / a repair's progress step) and --trigger-summary."""
    texts: list[str] = []
    for value in (args.summary, args.short, args.recap, args.next, args.title,
                  getattr(args, "long", None), getattr(args, "reason", None),
                  getattr(args, "trigger_summary", None)):
        if value:
            texts.append(value)
    if args.suggest:
        texts.extend(s for s in args.suggest if s)
    long_file = getattr(args, "long_file", None)
    if long_file:
        body = _read_text_best_effort(long_file)
        if body:
            texts.append(body)
    structured = getattr(args, "structured", None)
    if structured:
        raw = _read_text_best_effort(structured)
        if raw:
            texts.append(raw)
            try:
                texts.extend(_json_strings(json.loads(raw)))
            except ValueError:
                pass
    return texts


def _vault_script_path() -> Path:
    """<repo>/pa/scripts/credential_vault.py, from this file's own location
    (scripts -> voice-inbox -> projects -> repo)."""
    return Path(__file__).resolve().parent.parent.parent.parent / "pa" / "scripts" / "credential_vault.py"


def refuse_secret_leak() -> NoReturn:
    """The leak refusal: the exact line on stderr (the guard's contract), the
    usual {"ok": false} JSON on stdout like every other refusal, exit 2."""
    print(REFUSAL_MESSAGE, file=sys.stderr)
    fail(REFUSAL_MESSAGE, code=2)


def _get_vault_values() -> list[str] | None:
    """Run credential_vault.py values and return the list of secrets.
    
    Returns None on any failure (fail-open), or the list of secret strings.
    """
    # Test seam: allow overriding the command for testing
    cmd_override = os.environ.get("PA_VAULT_VALUES_CMD")
    if cmd_override:
        try:
            cmd = shlex.split(cmd_override)
        except ValueError:
            print("vault leak guard: failed to parse PA_VAULT_VALUES_CMD", file=sys.stderr)
            return None
    else:
        vault_script = _vault_script_path()
        if not vault_script.exists():
            print("vault leak guard: credential_vault.py not found", file=sys.stderr)
            return None
        cmd = [sys.executable, str(vault_script), "values"]
    
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=VAULT_VALUES_TIMEOUT,
            encoding="utf-8",
            errors="replace",
        )
    except subprocess.TimeoutExpired:
        print("vault leak guard: credential_vault.py values timed out", file=sys.stderr)
        return None
    except OSError as e:
        print(f"vault leak guard: failed to run credential_vault.py ({e})", file=sys.stderr)
        return None
    
    if result.returncode != 0:
        print(f"vault leak guard: credential_vault.py values exited {result.returncode}", file=sys.stderr)
        return None
    
    try:
        values = json.loads(result.stdout.strip())
    except json.JSONDecodeError:
        print("vault leak guard: credential_vault.py values returned invalid JSON", file=sys.stderr)
        return None
    
    if not isinstance(values, list):
        print("vault leak guard: credential_vault.py values returned non-array JSON", file=sys.stderr)
        return None
    
    # Filter to strings only
    return [v for v in values if isinstance(v, str)]


def check_secret_leak(args: argparse.Namespace) -> bool:
    """Check if any vault secret appears in the answer texts.
    
    Returns True if a leak was detected and the completion should be refused.
    Returns False if no leak or fail-open (vault unavailable).
    """
    if _member_tenant_guard.is_member():
        # Members cannot read the vault (credential_vault.py refuses them by
        # design), so there is no operator secret for them to leak: skip the
        # check quietly - log only, nothing on the member's stderr.
        logging.getLogger("task_complete").info(
            "vault leak guard skipped: member role cannot read the vault")
        return False
    vault_values = _get_vault_values()
    if vault_values is None:
        # Fail open - vault unavailable, allow completion
        return False
    
    if not vault_values:
        # No secrets in vault, nothing to check
        return False
    
    answer_texts = _collect_answer_texts(args)
    for text in answer_texts:
        for secret in vault_values:
            if secret and secret in text:
                return True
    
    return False


# ---------------------------------------------------------------------------
# Duplicate-close guard (2026-09-12, incident vi-499aac51e800): a worker
# closed the operator's tap-to-record request with "already transcribed and
# routed ... closes out a duplicate/stale ledger entry for the same task" —
# no covering task existed, the request silently vanished, and the loss only
# surfaced when the operator asked where their message had gone. A summary
# that claims this request is covered elsewhere must now NAME the covering
# task with --covered-by, and the claim is verified against the LEDGER (the
# artifact), never taken on faith:
#   1. the covering task must exist in this tenant;
#   2. it must have actually progressed (running/awaiting_input/done — the
#      incident's phantom target was "already routed" yet nothing carried
#      the request anywhere);
#   3. it must carry the SAME request, by content-word overlap.
# The overlap floor is calibrated on the incident itself: the dropped
# request vs the logo-consistency request it was wrongly closed against
# scores 0.071; paraphrased genuine duplicates score 0.20+. 0.15 sits in
# that gap, pinned from both sides by tests/test_worker_scripts.py. The
# regex was tuned against all 259 real completion summaries in the ledger:
# bare "duplicate"/"already sent"/"same task" phrasings fire on ordinary
# prose, so only close-out anchors are matched (~4/259, 3 of them true
# duplicate-closes). A worker the gate refuses can still complete by doing
# the work and writing a plain outcome summary — the refusal message says so.
# ---------------------------------------------------------------------------
DUPLICATE_CLAIM_RE = re.compile(
    r"\bcloses?\s+out\s+(?:an?\s+|the\s+)?(?:duplicate|stale)\b"
    r"|\bstale\s+duplicate\b"
    r"|\bduplicate\s+(?:of|ledger|entry|dispatch|task|note|request|ask|route)\b"
    r"|\balready\s+(?:been\s+)?(?:transcribed|routed|under\s?way)\b"
    r"|\bstale\s+ledger\b",
    re.IGNORECASE)
COVERED_BY_MIN_OVERLAP = 0.15
COVERED_BY_ACTIVE_STATES = ("running", "awaiting_input", "done")
GUARD_STOPWORDS = frozenset("""a an the and or but if then else when at by for with about against
between into through during before after above below to from up down in out on off over under again
further once here there all any both each few more most other some such no nor not only own same so
than too very can will just should now i is are was were be been being have has had do does did doing
would could ought it its this that these those of as my me you your he she they them their we us what
which who whom am until while yeah actually""".split())


def content_words(text: str) -> set[str]:
    """Lowercased content words (3+ chars, stopwords dropped) for overlap."""
    return {w for w in re.findall(r"[a-z0-9']+", (text or "").lower())
            if len(w) > 2 and w not in GUARD_STOPWORDS}


def request_overlap(a: str, b: str) -> float:
    """Jaccard overlap of two requests' content-word sets (0.0..1.0)."""
    wa, wb = content_words(a), content_words(b)
    if not wa or not wb:
        return 0.0
    return len(wa & wb) / len(wa | wb)


def verify_covered_by(conn, task: dict, cover_id: str) -> None:
    """Refuse (via fail) any --covered-by claim the ledger does not support."""
    cover = conn.execute(
        "SELECT task_id, tenant_id, state, request_text FROM tasks WHERE task_id = ?",
        (cover_id,),
    ).fetchone()
    if cover is None:
        fail(f"covering task not found: {cover_id} — a duplicate close must name a "
             f"real task that carries this same request")
    if cover_id == task["task_id"]:
        fail(f"covering task is this task itself — a request cannot cover itself; "
             f"name a different task carrying the same request or do the work")
    if cover["tenant_id"] != task["tenant_id"]:
        fail(f"covering task belongs to another tenant: {cover_id}")
    if cover["state"] not in COVERED_BY_ACTIVE_STATES:
        fail(f"covering task {cover_id} is still '{cover['state']}' — a duplicate "
             f"close needs it to have actually progressed (running/awaiting_input/"
             f"done); wait for it or do the work here")
    overlap = request_overlap(task["request_text"], cover["request_text"])
    if overlap < COVERED_BY_MIN_OVERLAP:
        fail(f"covering task {cover_id} requests different work (word overlap "
             f"{overlap:.0%} < {COVERED_BY_MIN_OVERLAP:.0%}) — a duplicate close "
             f"must point at a task carrying the SAME request; either do the work "
             f"or pick the right covering task")


# ---------------------------------------------------------------------------
# Summary-shape guard (2026-09-14): the --summary is the OUTCOME for the
# operator — what was asked and what resulted, in plain language. The junk
# source this kills: transcribe-route workers closing tasks with the ROUTING
# COMMAND OUTPUT as the summary ("Routed and verified. **Command output**
# (exit 0): ```json ..."). Refusals anchor on the structural furniture only
# receipts carry — the Command output / exit 0 / {"ok" markers, and a
# transcript re-paste of 2+ verbatim request sentences — with the receipt
# verb prefixes as the fast path (verb AND marker together, so an honest
# "Routed to billing; the refund is confirmed" outcome never fires). A bare
# code fence is deliberately NOT a marker: the route injection teaches fenced
# blocks as legitimate answer-card formatting and the card renders them.
#
# Link-claim class — citation: 2026-11-28, vi-f59f32b8dfe5 turns vi-f073dca0bed4 / vi-2f9193e9950a — link-claim receipts.
# Two operator-facing turns closed with process narration CLAIMING a WhatsApp/wa.me link was generated or provided
# while carrying no link at all. The marker gate could not see them. A summary
# that claims a link was made (a provision verb within 60 chars before a link
# noun) but contains no URL anywhere is refused; a summary that mentions a link
# AND carries the real URL passes. False refusals are worse than misses; every
# refusal exits non-zero naming the standard, so the worker retries with a real
# plain-language summary.
# ---------------------------------------------------------------------------
RECEIPT_PREFIX_RE = re.compile(
    r"^\s*(?:routed\b|done\.\s*task\b|transcribed\s+and\s+routed\b)",
    re.IGNORECASE)
RECEIPT_MARKER_RE = re.compile(r"Command output|exit 0|\{\"ok\"", re.IGNORECASE)
REPASTE_MIN_SENTENCES = 2
REPASTE_MIN_WORDS = 10
# Provision verb within 60 chars before a link noun (link | url | wa.me).
# "made" is deliberately absent: "I made a booking; a confirmation link will arrive" is an honest outcome (2026-11-28).
LINK_CLAIM_RE = re.compile(
    r"\b(?:generated|provided|created|built|prepared|shared|sent)\b"
    r".{0,60}?\b(?:link|url|wa\.me)\b",
    re.IGNORECASE)
# Any real URL target: scheme URL, www., or a markdown link target.
URL_PRESENT_RE = re.compile(r"https?://|www\.|\]\(http", re.IGNORECASE)


def receipt_summary_refusal(summary: str, *, glance: bool = False) -> str | None:
    """One-line refusal for a receipt-shaped --summary, or None when it passes.

    `glance` stands the LINK-CLAIM branch down — that branch is a
    worker-presentation gate (see the --glance call site's comment, incident
    vi-a22d5deef5eb). The command-output-marker branch never stands down:
    process output is not an answer on any path."""
    if RECEIPT_MARKER_RE.search(summary) is None:
        # Link-claim receipts: narration that a link was made, with no link carried.
        if (not glance
                and LINK_CLAIM_RE.search(summary) is not None
                and URL_PRESENT_RE.search(summary) is None):
            return ("--summary claims a link was provided but carries no link: the "
                    "card must contain the actual link (or the real outcome text), "
                    "never a narration about having produced one; re-run with a "
                    "real plain-language summary")
        return None
    shape = ("receipt verb + command-output markers"
             if RECEIPT_PREFIX_RE.search(summary) else "command-output markers")
    return ("--summary reads like a routing receipt (" + shape + "), not an outcome: "
            "the summary must state the outcome for the operator — what was asked "
            "and what resulted — in plain language, never the command output or "
            "other process output; re-run with a real plain-language summary")


# ---------------------------------------------------------------------------
# Template-placeholder guard (2026-11-28, incident vi-baf9f1da78df): an LFM3
# worker closed two voice-inbox tasks with `--summary "<the complete answer>"`
# — the literal placeholder copied from the dispatch prompt's example
# command — and the card rendered it verbatim. A bare template slot is
# process output, not an answer: when the WHOLE text (stripped) is one
# angle-bracket slot, refuse. Text that merely CONTAINS brackets inside a
# real sentence ("Use the <Enter> key", "a < b > c") is ordinary text and
# must pass — fullmatch against the stripped text is what draws that line.
# Same family as the receipt guard: refusal exits non-zero naming the
# standard, so the worker retries with the real text.
# ---------------------------------------------------------------------------
PLACEHOLDER_RE = re.compile(r"<[^<>\n]{1,80}>")


def placeholder_refusal(text: str | None, flag: str) -> str | None:
    """Refusal when the whole text (stripped) is ONE angle-bracket template slot."""
    if text is None:
        return None
    if PLACEHOLDER_RE.fullmatch(text.strip()) is None:
        return None
    return (f"{flag} is a template placeholder ({text.strip()}), not an answer: "
            "replace it with the real outcome for the operator — what was asked "
            "and what resulted — in plain language; re-run with the actual text")


# ---------------------------------------------------------------------------
# Envelope-strip guard (2026-11-12, incident vi-f0ed8aa4344c): zclaude workers
# wrapped four answer summaries in a worker-invented envelope — a literal
# `@---` line at the top and `---@` at the bottom — defined nowhere in the
# repo, prompts or docs; the answering session invented it at the first close
# and every later close copied the pattern from its conversation history. The
# structural guards around here check shape but never reject junk envelope
# lines, so the card rendered them verbatim. The strip normalizes the answer
# at ingest (before every guard below, so the cleaned text is what is checked
# AND stored): only lines at the very top / very bottom that match
# ENVELOPE_LINE_RE AND contain '@' are removed — a bare `---` horizontal rule
# is legitimate markdown and must survive, interior lines are never touched,
# and a text carrying no markers comes back byte-for-byte. Fail-open: on any
# doubt the text is returned unchanged; the strip never raises.
# ---------------------------------------------------------------------------
ENVELOPE_LINE_RE = re.compile(r"^@?[=\-–—:~_]{3,}@?$")


def strip_answer_envelope(text: str) -> tuple[str, list[str]]:
    """Remove worker-invented envelope marker lines (e.g. '@---' / '---@')
    from the very top and very bottom of an answer text. Only lines that
    CONTAIN '@' match — a bare '---' horizontal rule is legitimate markdown
    and must survive. Interior lines are never touched. Returns the cleaned
    text and the removed lines (empty list = no-op)."""
    try:
        if not isinstance(text, str) or not text:
            return text, []
        lines = text.splitlines(keepends=True)

        def is_marker(line: str) -> bool:
            stripped = line.strip()
            return ("@" in stripped
                    and ENVELOPE_LINE_RE.fullmatch(stripped) is not None)

        removed: list[str] = []
        start, end = 0, len(lines)
        while start < end:
            stripped = lines[start].strip()
            if not stripped:
                start += 1  # blank — only trimmed when a marker was removed
                continue
            if is_marker(lines[start]):
                removed.append(stripped)
                start += 1
                continue
            break
        while end > start:
            stripped = lines[end - 1].strip()
            if not stripped:
                end -= 1
                continue
            if is_marker(lines[end - 1]):
                removed.append(stripped)
                end -= 1
                continue
            break
        if not removed:
            return text, []
        kept = lines[start:end]
        # Re-trim only the blank lines the removal left behind at the new
        # edges — interior blank lines are never reflowed.
        while kept and not kept[0].strip():
            del kept[0]
        while kept and not kept[-1].strip():
            del kept[-1]
        return "".join(kept), removed
    except Exception:
        return text, []


def transcript_repaste_hit(summary: str, request_text: str | None) -> bool:
    """True when 2+ full request sentences (>=10 words each) appear verbatim in
    the summary — a re-pasted transcript is process, never the answer."""
    normalized = " ".join((summary or "").lower().split())
    if not normalized:
        return False
    sentences = re.split(r"(?<=[.!?])\s+", (request_text or "").replace("\n", " "))
    long_sentences = (" ".join(s.lower().split()) for s in sentences
                      if len(s.split()) >= REPASTE_MIN_WORDS)
    hits = sum(1 for s in long_sentences if s in normalized)
    return hits >= REPASTE_MIN_SENTENCES


# ---------------------------------------------------------------------------
# Flat-prose presentation guard (2026-09-23, incident vi-4399b3419c50): the
# answer card renders markdown — blank lines between points, ### headings,
# **bold**, - lists, pipe tables — and a LONG summary written as ONE unbroken
# paragraph lands as a prose wall, which is what the operator saw. The guard
# is deliberately STRICTER than the renderer's promotion rules (it also fires
# on label-value blocks and inline enumerators the renderer can promote):
# a false refusal costs the worker one reformat, a missed wall costs the
# operator the whole presentation. Fires only when the text is long AND
# carries none of blank-line paragraphing, a line-start heading/bullet/table
# line, **bold**, or two line-start numbered items (the renderer's own
# >=2-marks list rule). Short answers never fire; refusing at close keeps the
# worker present to reformat — the one moment a fix is cheap.
# ---------------------------------------------------------------------------
FLAT_PROSE_MAX_CHARS = 300
_LINE_START_RICH_RE = re.compile(r"^(?:#{1,6}\s|[-*•]\s|\d{1,3}[.)]\s)")
_LINE_START_TABLE_RE = re.compile(r"^\|.*\|\s*$")


def flat_prose_refusal(text: str | None) -> str | None:
    """One-line refusal for a long summary with no structural marker, or None
    when it passes. Same channel and spirit as the receipt guard above."""
    raw = text or ""
    if len(raw) <= FLAT_PROSE_MAX_CHARS:
        return None
    normalized = raw.replace("\r\n", "\n")
    # The renderer's own paragraph rule is /\n\s*\n/ (answerParagraphs), so
    # whitespace-only separator lines count as structure here too.
    if re.search(r"\n\s*\n", normalized):
        return None
    numbered_marks = 0
    for line in normalized.split("\n"):
        stripped = line.strip()
        if _LINE_START_RICH_RE.match(stripped):
            if re.match(r"\d{1,3}[.)]\s", stripped):
                numbered_marks += 1
                if numbered_marks >= 2:
                    return None
            else:
                return None
        elif _LINE_START_TABLE_RE.match(stripped) or "**" in stripped:
            return None
    return ("--summary is one unbroken block of prose (over "
            f"{FLAT_PROSE_MAX_CHARS} characters with no blank lines, headings, "
            "bullets, bold, or table formatting) — the answer card renders "
            "markdown (blank lines between points, ### headings, **bold**, "
            "- lists, pipe tables), so re-run with the same content broken "
            "into paragraphs and formatted so it reads richly")


# ---------------------------------------------------------------------------
# Paragraph-wall guard (2026-11-06, incident vi-f3f855d81f78): the TERMINAL
# completion gate is two-tier. flat_prose_refusal (above) treats a blank-line
# paragraph break as structure, so a 2000-character answer split into three
# dense paragraphs passes it — and still lands as a wall on a phone card. Past
# WALL_PROSE_MAX_CHARS a summary therefore needs at least one REAL rich marker:
# a line-start heading/bullet, a table line, **bold** anywhere, or two
# line-start numbered items (the same scan shape as flat_prose_refusal, minus
# its blank-line escape). Refusing at close keeps the worker present to
# reformat — the one moment a fix is cheap. Deliberately wired ONLY into the
# --task completion gate, never --create: the DLQ transport reshapes skill
# deliverables into bare paragraphs (pa/src/lib/flat-prose-shaper.ts), so a
# refusal there would re-create the 2026-09-28 quarantine storm.
# ---------------------------------------------------------------------------
WALL_PROSE_MAX_CHARS = 1200


def wall_of_paragraphs_refusal(text: str | None) -> str | None:
    """One-line refusal for a long summary that is only paragraphs with no
    rich marker, or None when it passes. Same channel and spirit as
    flat_prose_refusal above, one tier higher: paragraph breaks alone are not
    structure past WALL_PROSE_MAX_CHARS."""
    raw = text or ""
    if len(raw) <= WALL_PROSE_MAX_CHARS:
        return None
    normalized = raw.replace("\r\n", "\n")
    numbered_marks = 0
    for line in normalized.split("\n"):
        stripped = line.strip()
        if _LINE_START_RICH_RE.match(stripped):
            if re.match(r"\d{1,3}[.)]\s", stripped):
                numbered_marks += 1
                if numbered_marks >= 2:
                    return None
            else:
                return None
        elif _LINE_START_TABLE_RE.match(stripped) or "**" in stripped:
            return None
    return ("--summary is a wall of bare paragraphs (over "
            f"{WALL_PROSE_MAX_CHARS} characters with no headings, bullets, "
            "bold, or table formatting) — the answer card renders markdown, "
            "and a long summary of unbroken paragraphs reads horribly on a "
            "phone. Re-run with the same content broken into sections "
            "(### headings, - bullets, **bold** lead-ins, pipe tables)")


# ---------------------------------------------------------------------------
# Deferral-promise close guard (2026-11-02, incident vi-2dea22e57a95): a
# worker's ANSWER can BE a promise ("I'll resume automatically when the
# deep-planner finishes") — the turn then completes done with the deferral
# riding in the text, and nothing owns it: no condition-resume armed, no
# watch running, and the fallback sweeps cover stuck tasks, never done turns.
# That conversation went silent forever. This guard makes turn-completion
# rule 4 ("Never promise a later report without arming one") deterministic at
# the finish line: a completion whose --summary or --short carries a
# promise-shaped future commitment is REFUSED unless an owned follow-up
# already exists for the conversation — an ACTIVE condition-resume arm for
# the task/conversation (chat/thread arms match routed_to) or an ACTIVE
# watch-job row whose source.originTaskId names the task. The refusal names
# the arm recipe, so the way out is the rule's own instruction: arm the
# return first, then complete again — or finish the work and answer with
# what IS done. The phrase list is the python twin of PROMISE_PHRASES in
# pa/src/lib/promise-critic.ts (the ONE promise vocabulary, also the bot and
# PWA lane critic's); pinned list-equal by
# tests/test_task_complete_promise_guard.py — edit both together.
# Matching is contiguous-substring, case-insensitive — the same match the TS
# critic runs — so negations ("I won't follow up", "will not resume") and
# past tense ("I resumed") never fire, because no phrase is a substring of
# them.
# ---------------------------------------------------------------------------
PROMISE_PHRASES = [
    "i'll check",
    'i will check',
    "i'll report",
    'will report',
    "i'll inform",
    'will inform',
    "i'll update you",
    'will update you',
    'get back to you',
    'next time you message',
    "i'll let you know",
    'will let you know',
    "i'll follow up",
    'will follow up',
    'keep you posted',
    "i'll monitor",
    'check back',
    "i'll resume",
    'will resume',
    "i'll get back",
    "i'll come back",
    'will come back',
    'circle back',
    "i'll reach out",
    'will reach out',
    "i'll ping you",
    'will ping you',
    "i'll pick this up",
    'will pick this up',
]


def deferral_promise_hit(summary: str, short: str | None) -> str | None:
    """The first promise phrase riding the answer (summary then short), or
    None. Twin of the TS critic's match: lowercased substring."""
    for text in (summary, short):
        if not text:
            continue
        lower = text.lower()
        for phrase in PROMISE_PHRASES:
            if phrase in lower:
                return phrase
    return None


def active_followup_exists(task_id: str, task: dict) -> bool:
    """True when an owned follow-up covers this conversation: an ACTIVE
    condition-resume arm (`~/.pa/condition-resume/<id>.json`, status
    'active', conversation_id naming the task or its conversation root —
    or a chat/thread arm matching the task's routed_to topic key), or an
    ACTIVE watch job (`~/.pa/watch-jobs.json`, status 'active',
    source.originTaskId naming the task or the root). Tolerant reads: a
    missing directory is the normal empty case, and one malformed file is
    skipped, never fatal — the same tolerance read_lane_records applies."""
    home = pa_home()
    conversation_id = task.get("conversation_id") or task_id
    owned_ids = {task_id, conversation_id}
    cr_dir = os.path.join(home, "condition-resume")
    try:
        names = sorted(os.listdir(cr_dir))
    except OSError:
        names = []
    routed_to = str(task.get("routed_to") or "")
    for name in names:
        if not name.endswith(".json") or name.endswith(".tmp"):
            continue
        try:
            with open(os.path.join(cr_dir, name), encoding="utf-8") as fh:
                state = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(state, dict) or state.get("status") != "active":
            continue
        if state.get("conversation_id") in owned_ids:
            return True
        chat_id, thread_id = state.get("chat_id"), state.get("thread_id")
        if chat_id is not None and thread_id is not None and routed_to:
            if f"{chat_id}_{thread_id}" == routed_to:
                return True
    try:
        with open(os.path.join(home, "watch-jobs.json"), encoding="utf-8") as fh:
            store = json.load(fh)
    except (OSError, ValueError):
        store = None
    watches = store.get("watches") if isinstance(store, dict) else None
    if isinstance(watches, list):
        for watch in watches:
            if not isinstance(watch, dict) or watch.get("status") != "active":
                continue
            source = watch.get("source")
            origin = source.get("originTaskId") if isinstance(source, dict) else None
            if origin in owned_ids:
                return True
    return False


# ---------------------------------------------------------------------------
# Choice-echo close guard (Try-again wave, 2026-11-08, incident
# vi-22695fb1155f): a worker resumed with the operator's choice answer
# ("Try again") closed the task with "Task completed successfully with answer
# 'Try again'" — the choice label became the task's answer. A done close whose
# --short or --summary IS a choice option label of one of the task's OWN asks
# (pending or answered), or whose text quotes such a label back ("answer
# 'Try again'"), is REFUSED; the worker is told to do the work (or write the
# best answer from what it found) instead. Matching: normalized (case,
# surrounding quotes/punctuation, whitespace) equality, or the label wrapped in
# quotes inside the SHORT text. A long summary that merely mentions a label
# unquoted is untouched.
# ---------------------------------------------------------------------------
_ECHO_STRIP = " \t\r\n\"'`.,;:!?()[]{}*_-"


def _echo_norm(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().strip(_ECHO_STRIP)).lower()


def choice_option_labels(conn, task_id: str) -> list[str]:
    """Every choice option label offered by the task's own asks (any status)."""
    labels: list[str] = []
    try:
        rows = conn.execute(
            "SELECT params_json FROM input_requests WHERE task_id = ? AND kind = 'choice'",
            (task_id,),
        ).fetchall()
    except sqlite3.Error:
        return labels
    for row in rows:
        try:
            raw = row[0] if not isinstance(row, dict) else row["params_json"]
            options = json.loads(raw or "{}").get("options")
        except (ValueError, TypeError, AttributeError):
            continue
        if isinstance(options, list):
            labels.extend(o for o in options if isinstance(o, str) and o.strip())
    return labels


def choice_echo_hit(summary: str, short: str | None, labels: list[str]) -> str | None:
    """The first option label the close text echoes, or None."""
    for label in labels:
        want = _echo_norm(label)
        if not want:
            continue
        for text in (short, summary):
            if text and _echo_norm(text) == want:
                return label
        if short:
            low = short.lower()
            for q in ("'", '"', "`", "‘", "’", "“", "”"):
                if q + label.lower() + q in low:
                    return label
    return None


def choice_echo_refusal(label: str) -> str:
    return ("choice-echo guard: the answer is the operator's own choice "
            f"'{label}' echoed back, not an answer to the task. A choice "
            "label is an instruction. Do the work, or if the operator chose to "
            "answer with what you have, write the best answer from what was "
            "found and say plainly what is missing, then complete again with "
            "a --short and --summary that answer the original question")


def promise_refusal(task_id: str, matched: str) -> str:
    """The refusal message: names the phrase, why, and BOTH exits — arm the
    return (rule 4's own command), or finish the work and answer with what
    is done."""
    script = os.path.abspath(
        os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "..", "reminders", "condition_resume.py")).replace("\\", "/")
    return ("deferral-promise guard: the answer promises future work (matched "
            f"'{matched}') but nothing owns that promise — no active "
            "condition-resume arm or watch covers this conversation, and "
            "nothing re-invokes this run after it ends. Never end a run on a "
            "promise: either arm the return FIRST, then complete again — "
            f'python "{script}" arm --conversation-id {task_id} '
            '--label "<short label>" --condition "<what must be true first>" '
            '--action "<what to do then>" --first-check-in-minutes <minutes> — '
            "or finish the work in this run and complete with a summary that "
            "states what IS done, never what will be done later")


# ---------------------------------------------------------------------------
# Condition-resume follow-up close guard (2026-11-24 incident: a worker closed
# an `Automatic follow-up [cr-710a6d78]` turn done WITHOUT calling
# condition_resume.py resolve/rearm; the consumed reminder left
# cr-710a6d78.json status "active", pinning the conversation as Delayed).
# When projects/reminders/condition_resume.py fires a scheduled check it
# injects a system turn whose request_text starts with
# `Automatic follow-up [cr-<8hex>]: <label>. ...`. The reminder entry in
# reminders.json was consumed when that turn fired, so the worker MUST call
# `condition_resume.py resolve --id <cr-id> --outcome ...` OR
# `condition_resume.py rearm --id <cr-id>` before closing the turn. A done
# close whose closing task(s) include such a task while its
# `<PA_HOME>/condition-resume/<cr_id>.json` is still `status: "active"` and
# has no `rearmed` history event at/after the task's created_at is REFUSED
# inside the close transaction (everything rolls back). Fail-OPEN everywhere:
# non-CR tasks, missing/corrupt/non-dict state, non-active status,
# unparseable created_at, --glance, --replace-routing-receipt and
# PA_VOICE_SALVAGE_CLOSE are never blocked.
# ---------------------------------------------------------------------------
CR_FOLLOWUP_RE = re.compile(r"^Automatic follow-up \[(cr-[0-9a-f]{8})\]:")


def _parse_iso_utc(raw: str | None) -> datetime | None:
    """Parse an ISO-8601 timestamp to an aware UTC datetime, safely. A
    trailing `Z` means UTC; a naive timestamp is treated as UTC; any
    non-string / empty / unparseable input returns None (never raises)."""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except (ValueError, TypeError):
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def unresolved_cr_followup(conn, task_ids: list[str], home: str | None = None) -> tuple[str, str] | None:
    """First closing task that is an unresolved condition-resume follow-up.

    Returns (task_id, cr_id) or None. `task_ids` is deduped preserving order;
    empty -> None. A task matches when its request_text starts with
    `Automatic follow-up [cr-<8hex>]:`; its `<home or pa_home()>/condition-
    resume/<cr_id>.json` must exist, be a JSON dict, have status == "active",
    have a parseable created_at, AND have NO history entry with event ==
    "rearmed" at/after that task's created_at. Any read error, corrupt JSON,
    non-dict, non-active status, or unparseable timestamp skips the task
    (fail-open)."""
    seen: set[str] = set()
    ids: list[str] = []
    for tid in task_ids:
        if tid in seen:
            continue
        seen.add(tid)
        ids.append(tid)
    if not ids:
        return None
    root = home or pa_home()
    placeholders = ",".join("?" for _ in ids)
    rows = conn.execute(
        f"SELECT task_id, request_text, created_at FROM tasks WHERE task_id IN ({placeholders})",
        ids).fetchall()
    for row in rows:
        match = CR_FOLLOWUP_RE.match(row["request_text"] or "")
        if not match:
            continue
        cr_id = match.group(1)
        try:
            with open(os.path.join(root, "condition-resume", cr_id + ".json"),
                      encoding="utf-8") as fh:
                state = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(state, dict):
            continue
        if state.get("status") != "active":
            continue
        task_created = _parse_iso_utc(row["created_at"])
        if task_created is None:
            continue
        history = state.get("history")
        if isinstance(history, list):
            rearmed = False
            for entry in history:
                if not isinstance(entry, dict):
                    continue
                if entry.get("event") != "rearmed":
                    continue
                at = _parse_iso_utc(entry.get("at"))
                if at is not None and at >= task_created:
                    rearmed = True
                    break
            if rearmed:
                continue
        return (row["task_id"], cr_id)
    return None


def cr_followup_refusal(task_id: str, cr_id: str) -> str:
    """The refusal message: names task_id + cr_id and BOTH exits - resolve
    (met/cancelled/exhausted) or rearm - with the exact condition_resume.py
    script path computed the same way promise_refusal does."""
    script = os.path.abspath(
        os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "..", "reminders", "condition_resume.py")).replace("\\", "/")
    return (
        "condition-resume follow-up guard: task "
        f"{task_id} is an `Automatic follow-up [{cr_id}]:` turn whose "
        f"condition-resume state ({cr_id}.json) is still status \"active\" and "
        "was not rearmed in this turn. The reminder was already consumed when "
        "this turn fired, so nothing will re-check it: the turn cannot close "
        "done until the follow-up is owned. Either resolve it or re-arm it "
        f"FIRST, then complete again. Call `condition_resume.py resolve` or "
        f"`condition_resume.py rearm` for {cr_id}: "
        f'python "{script}" resolve --id {cr_id} --outcome met '
        '--note "<what happened>" (or --outcome cancelled / --outcome '
        "exhausted) - condition_resume.py resolve; or "
        f'python "{script}" rearm --id {cr_id} - condition_resume.py rearm')


# ---------------------------------------------------------------------------
# Quick-reply chips (--suggest, AI-234): the worker emits 0..4 plain-language
# follow-up labels in the SAME task_complete.py call as the answer. The
# plain-language guard (sanitize_suggested_items) is the Python twin of the
# TS sanitizeSuggestedItems in projects/telegram-bot/src/logic.ts — the two
# regex sets are pinned byte-equal by tests/test_worker_scripts.py. Fail-OPEN:
# drop the offender, keep the survivors; chips never block the answer. A
# fully-non-plain set (all dropped) exits non-zero so the worker sees it, but
# the --summary still writes.
# ---------------------------------------------------------------------------
SUGGESTED_ITEM_MAX = 4
SUGGESTED_ITEM_LABEL_MAX = 40
# The exact regex set from the AI-234 spec: the structural furniture that only
# appears in code/paths/URLs, never in plain product prose. Byte-synced to the
# TS twin in projects/telegram-bot/src/logic.ts (the sync test pins the string).
SUGGESTED_ITEM_NONPLAIN_RE = re.compile(
    r"[`{}[\]<>|=]"
    r"|\/\/"
    r"|\\"
    r"|\.\w{1,4}\b"
    r"|http"
    r"|0x[0-9a-fA-F]+",
    re.IGNORECASE)


def sanitize_suggested_items(raw: list[str] | None) -> list[str]:
    """Drop any chip that is not plain product language. Fail-OPEN: keep the
    survivors, drop the offenders. Mirrors the TS sanitizeSuggestedItems."""
    if not raw:
        return []
    seen: set[str] = set()
    kept: list[str] = []
    for label in raw:
        if not isinstance(label, str):
            continue
        text = label.strip()
        if not text or len(text) > SUGGESTED_ITEM_LABEL_MAX:
            continue
        if SUGGESTED_ITEM_NONPLAIN_RE.search(text) is not None:
            continue
        if text in seen:
            continue
        seen.add(text)
        kept.append(text)
    return kept[:SUGGESTED_ITEM_MAX]


# ---------------------------------------------------------------------------
# Structured answer data (--structured, P1): validates the JSON shape the
# worker passes alongside --summary. The shape is intentionally permissive —
# required fields only (type, items/steps, item.name), unknown fields allowed
# (forward-compatible). The markdown --summary is always the full answer;
# structured data is ADDITIONAL, not a replacement. The PWA falls back to
# markdown when result_structured is NULL or unparseable.
# ---------------------------------------------------------------------------
STRUCTURED_MAX_BYTES = 65536  # 64 KB
STRUCTURED_TYPES = ("comparison", "listing", "guide", "form-set", "summary")
STRUCTURED_MAX_ITEMS = 20
ACTION_KINDS = ("call", "link", "task", "save", "share")


def validate_structured(data: object, source_path: str) -> str:
    """Validate the structured-data JSON object and return it as a compact
    JSON string. Calls parser.error (via fail) on any validation failure."""
    if not isinstance(data, dict):
        fail(f"--structured: {source_path} must contain a JSON object, got {type(data).__name__}")
    # type
    type_val = data.get("type")
    if not isinstance(type_val, str):
        fail(f"--structured: 'type' must be a string, got {type(type_val).__name__}")
    if type_val not in STRUCTURED_TYPES:
        fail(f"--structured: 'type' must be one of {', '.join(STRUCTURED_TYPES)}, got '{type_val}'")
    # items vs steps
    if type_val == "form-set":
        steps = data.get("steps")
        if not isinstance(steps, list):
            fail(f"--structured: 'steps' must be an array for type 'form-set'")
        if not 1 <= len(steps) <= STRUCTURED_MAX_ITEMS:
            fail(f"--structured: 'steps' has {len(steps)} entries, max {STRUCTURED_MAX_ITEMS}")
        submit = data.get("submit")
        if submit is not None and submit not in ("create-task", "update-conversation", "save-only"):
            fail("--structured: 'submit' must be one of create-task, update-conversation, save-only")
        if "submit_early" in data and not isinstance(data["submit_early"], bool):
            fail("--structured: 'submit_early' must be a boolean")
        # Pass 1 — step ids must exist and be unique before any branch can be
        # checked against them (a branch may target a later step).
        step_ids: set[str] = set()
        for i, step in enumerate(steps):
            if not isinstance(step, dict):
                fail(f"--structured: steps[{i}] must be an object")
            step_id = step.get("id")
            if not isinstance(step_id, str) or not re.fullmatch(
                    r"[a-z0-9][a-z0-9-]{0,39}", step_id):
                fail(f"--structured: steps[{i}].id must match ^[a-z0-9][a-z0-9-]{{0,39}}$")
            if step_id in step_ids:
                fail(f"--structured: steps[{i}].id '{step_id}' is not unique")
            step_ids.add(step_id)
        # Pass 2 — per-step shape. The question text is `prompt` or `title`
        # (either; the widget schema's word and the SPEC example's word).
        for i, step in enumerate(steps):
            where = f"steps[{i}]"
            raw_prompt = step.get("prompt")
            prompt = raw_prompt if (isinstance(raw_prompt, str) and raw_prompt.strip()) else step.get("title")
            if not isinstance(prompt, str) or not prompt.strip():
                fail(f"--structured: {where} needs a non-empty 'prompt' or 'title'")
            locked = step.get("locked") is True
            if locked:
                if not isinstance(step.get("answer"), str) or not step["answer"].strip():
                    fail(f"--structured: {where}.answer must be a non-empty string on a locked step")
            step_type = step.get("type")
            if step_type is not None and step_type not in ("choice", "text", "confirm", "file"):
                fail(f"--structured: {where}.type must be one of choice, text, confirm, file")
            labels: list[str] = []
            if step_type in (None, "choice", "confirm") and not locked:
                options = step.get("options")
                if step_type != "confirm" or options is not None:
                    if not isinstance(options, list) or not options:
                        fail(f"--structured: {where}.options must be a non-empty array")
                    for j, opt in enumerate(options):
                        label = opt if isinstance(opt, str) else (opt.get("label") if isinstance(opt, dict) else None)
                        if not isinstance(label, str) or not label.strip():
                            fail(f"--structured: {where}.options[{j}] needs a non-empty label")
                        labels.append(label)
                else:
                    # A confirm without options answers Yes/No on the client —
                    # seed the implicit labels so `preselected` and `branch`
                    # keys are checked against what the operator can answer.
                    labels = ["Yes", "No"]
            if len(labels) != len(set(labels)):
                fail(f"--structured: {where}.options labels must be unique")
            if "preselected" in step:
                if locked or step_type == "file":
                    fail(f"--structured: {where}.preselected needs an answerable option/text step")
                if step_type == "text":
                    if not isinstance(step["preselected"], str) or not step["preselected"].strip():
                        fail(f"--structured: {where}.preselected must be a non-empty string")
                elif step["preselected"] not in labels:
                    fail(f"--structured: {where}.preselected must equal one option label")
            if submit == "save-only" and step_type == "file":
                fail(f"--structured: {where} is a file step but 'submit' is save-only — a file cannot be kept on-device")
            branch = step.get("branch")
            if branch is not None:
                if not isinstance(branch, dict):
                    fail(f"--structured: {where}.branch must be an object")
                if not locked and step_type in ("text", "file"):
                    fail(f"--structured: {where}.branch needs option/answer-keyed steps, not a {step_type} step")
                for key, target in branch.items():
                    if locked:
                        if key != step.get("answer"):
                            fail(f"--structured: {where}.branch['{key}'] must match the locked step's answer")
                    elif labels and key not in labels:
                        fail(f"--structured: {where}.branch['{key}'] must match an option label")
                    if not isinstance(target, str) or target not in step_ids:
                        fail(f"--structured: {where}.branch['{key}'] must name a declared step id")
                    if target == step.get("id"):
                        fail(f"--structured: {where}.branch['{key}'] must not point at its own step")
    else:
        items = data.get("items")
        if not isinstance(items, list):
            fail(f"--structured: 'items' must be an array for type '{type_val}'")
        if len(items) > STRUCTURED_MAX_ITEMS:
            fail(f"--structured: 'items' has {len(items)} entries, max {STRUCTURED_MAX_ITEMS}")
        for i, item in enumerate(items):
            if not isinstance(item, dict):
                fail(f"--structured: items[{i}] must be an object")
            if not isinstance(item.get("name"), str) or not item["name"].strip():
                fail(f"--structured: items[{i}].name must be a non-empty string")
            attrs = item.get("attributes")
            if attrs is not None and not isinstance(attrs, dict):
                fail(f"--structured: items[{i}].attributes must be an object")
            actions = item.get("actions")
            if actions is not None:
                if not isinstance(actions, list):
                    fail(f"--structured: items[{i}].actions must be an array")
                for j, action in enumerate(actions):
                    if not isinstance(action, dict):
                        fail(f"--structured: items[{i}].actions[{j}] must be an object")
                    if not isinstance(action.get("label"), str) or not action["label"].strip():
                        fail(f"--structured: items[{i}].actions[{j}].label must be a non-empty string")
                    kind = action.get("kind")
                    if not isinstance(kind, str) or kind not in ACTION_KINDS:
                        fail(f"--structured: items[{i}].actions[{j}].kind must be one of {', '.join(ACTION_KINDS)}, got '{kind}'")
            if "summary" in item and not isinstance(item["summary"], str):
                fail(f"--structured: items[{i}].summary must be a string")
            if "description" in item and not isinstance(item["description"], str):
                fail(f"--structured: items[{i}].description must be a string")
            if "points" in item:
                if not isinstance(item["points"], list):
                    fail(f"--structured: items[{i}].points must be an array")
                for j, point in enumerate(item["points"]):
                    if not isinstance(point, str) or not point.strip():
                        fail(f"--structured: items[{i}].points[{j}] must be a non-empty string")
            if "done" in item and not isinstance(item["done"], bool):
                fail(f"--structured: items[{i}].done must be a boolean")
    # Size cap. allow_nan=False: Python's default emits bare NaN/Infinity,
    # which json.loads reads back but JSON.parse REJECTS — a stored value the
    # PWA can never parse would silently fall back to markdown while looking
    # like a stored structured answer.
    try:
        encoded = json.dumps(data, ensure_ascii=False, allow_nan=False)
    except ValueError:
        fail(f"--structured: {source_path} contains a non-finite number "
             "(NaN/Infinity are not valid JSON)")
    if len(encoded.encode("utf-8")) > STRUCTURED_MAX_BYTES:
        fail(f"--structured: JSON exceeds {STRUCTURED_MAX_BYTES} bytes")
    return encoded


# ---------------------------------------------------------------------------
# Result attachments (--attach, AI-244): copies into files/<task_id>/ under
# the attachments backend's rules — byte-for-byte the same copy semantics
# as task_blocker_ask.py's screenshot attach (sanitize_name +
# stored_result_name below mirror its sanitize_name + stored_blocker_name,
# prefix swapped to result-). The directory listing IS the registration:
# the app's attachmentEntries serves every non-audio.*/non-tmp-* file on
# the task's card, so a copied artifact surfaces with no contract field.
# ---------------------------------------------------------------------------
def sanitize_name(filename: str) -> str:
    """The attachments backend's sanitizeUploadName (src/routes.ts), same rules:
    keep [A-Za-z0-9._-], strip leading dots, fall back to upload.bin."""
    base = (filename or "").replace("\\", "/").split("/").pop()
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", base).lstrip(".")
    return cleaned or "upload.bin"


def stored_result_name(task_dir: str, source_path: str) -> str:
    """`result-<sanitized basename>`, de-conflicted with -2, -3, … before the
    extension (storedAttachmentName's loop). The prefix is the registration
    guarantee: the listing excludes `^audio\\.` and `^tmp-`, and a `result-`
    name can match neither."""
    candidate = "result-" + sanitize_name(os.path.basename(source_path))
    stem, dot, ext = candidate.rpartition(".")
    n = 2
    while os.path.exists(os.path.join(task_dir, candidate)):
        candidate = f"{stem}-{n}{dot}{ext}" if dot else f"{candidate}-{n}"
        n += 1
    return candidate


def copy_attachments(task_id: str, paths: list[str], files_dir: str) -> list[tuple[str, str]]:
    """Copy each --attach file into files/<task_id>/ and return
    [(stored name, absolute forward-slashed path)]. Every path is checked
    BEFORE the first copy — a missing file fails side-effect-free. No
    --attach means no files dir created at all."""
    if not paths:
        return []
    for path in paths:
        if not os.path.isfile(path):
            fail(f"attachment not found: {path}")
    task_dir = os.path.join(files_dir, task_id)
    os.makedirs(task_dir, exist_ok=True)
    copied: list[tuple[str, str]] = []
    for path in paths:
        stored = stored_result_name(task_dir, path)
        staging = os.path.join(task_dir, "tmp-" + stored)
        shutil.copyfile(path, staging)
        final = os.path.join(task_dir, stored)
        os.replace(staging, final)
        copied.append((stored, final.replace("\\", "/")))
    return copied


# ---------------------------------------------------------------------------
# Attention page — retired to opt-in (2026-09-11, vi-08b2360d27b3): the
# operator-facing channel is now the web app's browser notifications, and this
# best-effort `pa ping` (Windows toast + operator private-chat mirror) no-ops
# unless PA_ATTENTION_ENABLED=1. The sanctioned pa send path is kept
# (ref-minted, logged; this script never calls the Telegram Bot API itself) so
# a deliberate re-enable pages here too. Model-authored copy rides a temp JSON
# payload file, never the command line, so no quoting surface exists.
# PA_NOTIFY_DISABLED=1 remains the kill switch (the test suites' global gate).
# Never raises and never blocks the ledger outcome: a lost page loses a
# notification, not the result.
# ---------------------------------------------------------------------------
ATTENTION_BODY_MAX = 140  # twin of NOTIF_BODY_MAX (src/contracts.ts, app.js, sw.js, pa web-push.ts)

def attention_body(short: str | None, summary: str | None, recap: str | None) -> str:
    """Notification body: the LATEST answer first (the --short verdict, else the
    first sentence of the summary, markdown markers stripped), then the
    conversation recap as context when it differs and room remain."""
    import re
    def strip_markers(text: str) -> str:
        if text is None:
            return ""
        text = re.sub(r"\\*\\*|__|`", "", text)
        text = re.sub(r"^#", "", text, flags=re.MULTILINE)
        text = re.sub(r"#", "", text)  # strip any remaining # characters
        text = re.sub(r"^- ", "", text, flags=re.MULTILINE)
        text = re.sub(r"^> ", "", text, flags=re.MULTILINE)
        text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
        text = re.sub(r"\s+", " ", text).strip()
        if not text:
            return ""
        # Drop leading [pa assert] lines
        text = re.sub(r"^\[pa assert\]\s*", "", text, flags=re.MULTILINE)
        return text

    if short and short.strip():
        answer = short.strip()
    elif summary:
        first_sentence = summary.split(". ")[0] + "."
        answer = strip_markers(first_sentence)
    elif recap:
        answer = strip_markers(recap)
    else:
        answer = ""

    recap_stripped = strip_markers(recap) if recap else ""
    if recap and recap_stripped and answer and recap_stripped != answer:
        if len(answer) + 3 + 30 <= ATTENTION_BODY_MAX:
            body = answer + " · " + recap_stripped
        else:
            body = answer
    else:
        body = answer
    # Final hard clip to 140 chars with word-boundary + …
    if len(body) > ATTENTION_BODY_MAX:
        body = body[:ATTENTION_BODY_MAX - 1].rsplit(" ", 1)[0] + "…"
    if not body:
        body = "Ready."
    return body


def fire_attention_ping(title: str, body: str) -> None:
    log_path = os.environ.get("PA_ATTENTION_LOG")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"title": title, "body": body}, ensure_ascii=False) + "\n")
        return
    if os.environ.get("PA_NOTIFY_DISABLED") == "1":
        return
    exe = shutil.which("pa")
    if not exe:
        return
    payload_path = None
    try:
        fd, payload_path = tempfile.mkstemp(suffix=".json", prefix="pa-ping-")
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"title": title, "body": body}, handle, ensure_ascii=False)
        # --no-pwacard: the ledger row is already the durable card; the pwaCard leg would mint a duplicate.
        subprocess.Popen(
            [exe, "ping", "--payload-file", payload_path, "--cleanup", "--no-pwacard"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:
        if payload_path and os.path.exists(payload_path):
            try:
                os.unlink(payload_path)
            except OSError:
                pass


def fire_origin_delivery(origin_topic: str, task_id: str, summary: str) -> None:
    """Cross-channel join delivery-back (unified routing brain phase B,
    WP-B11): a task created by a chat-topic message joining an app
    conversation also posts its answer back to that topic, through
    `pa notify --topic-thread` (the delivery demux — never a raw Bot API
    call). Fire-and-forget; never raises. PA_NOTIFY_DISABLED=1 skips it.
    PA_ORIGIN_DELIVERY_LOG (test seam) appends one JSON line instead."""
    if not isinstance(origin_topic, str) or not ORIGIN_TOPIC_RE.match(origin_topic) or origin_topic.startswith("0_"):
        return
    log_path = os.environ.get("PA_ORIGIN_DELIVERY_LOG")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"origin_topic": origin_topic, "task_id": task_id,
                                 "subject": ORIGIN_DELIVERY_SUBJECT, "body": summary},
                                ensure_ascii=False) + "\n")
        return
    if os.environ.get("PA_NOTIFY_DISABLED") == "1":
        return
    exe = shutil.which("pa")
    if not exe:
        return
    try:
        proc = subprocess.Popen(
            [exe, "notify", "--subject", ORIGIN_DELIVERY_SUBJECT, "--body-stdin",
             "--topic-thread", origin_topic, "--dedup-key", f"origin-answer:{task_id}"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        proc.stdin.write(summary.encode("utf-8"))
        proc.stdin.close()
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Skill deliverable create mode (--create, schema v17, 2026-09-21): a born-done
# (or born-failed) `source='skill'` task row + its received/completed|failed
# events + conversation_meta, all in ONE transaction. This script is the ONLY
# writer of 'skill' rows (the API keeps source in {'voice','text'}; the create
# path here bypasses createTask by design). The tenant is RESOLVED, never
# assumed (A-D13): PA_VOICE_INBOX_TENANT env wins, then PA_OPERATOR_USER_ID
# (env, then ~/.pa/secrets.env), then a single-row tenants-table fallback —
# hard-failing an unset var would silently lose a cron deliverable. The
# resolved id is verified against the tenants table so a mistyped override
# can never write to the wrong tenant. Attachment caps are NOT enforced here:
# the knobs are opt-in server config and worker scripts have no config
# plumbing (A-D3) — existence-only checks, same as the completion mode.
# ---------------------------------------------------------------------------
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
HOME_TOPIC_RE = re.compile(r"^-?\d+_\d+$")
ORIGIN_TASK_ID_RE = re.compile(r"^vi-[0-9a-f]{12}$")
ORIGIN_TOPIC_RE = re.compile(r"^-?\d+_\d+$")
ORIGIN_DELIVERY_SUBJECT = "Answer from the app conversation"
ORIGIN_TASK_IN_TITLE_RE = re.compile(r"vi-[0-9a-f]{12}")
FAILED_REASON_MAX = 300
CREATE_SCHEMA_MIN = 17

# WP-L readable triggers (2026-11-06): the machine-card writer's
# --trigger-summary rides the task.received payload under `trigger` — the
# SAME sanitizer contract as create_conversation_task.py's
# sanitize_trigger_summary (deliberate twin copy; the two must stay
# byte-equal — pinned by tests/test_trigger_summary.py's twin pin). One
# display line: whitespace collapses, edges strip, >300 chars truncates on a
# word boundary with an ellipsis. A blank trigger stores as NO key.
TRIGGER_SUMMARY_MAX_CHARS = 300


def sanitize_trigger_summary(raw: str | None) -> str:
    text = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not text:
        return ""
    if len(text) <= TRIGGER_SUMMARY_MAX_CHARS:
        return text
    return re.sub(r"\s+\S*$", "", text[: TRIGGER_SUMMARY_MAX_CHARS - 1]) + "…"

TENANT_ID_RE = re.compile(r"^t-[A-Za-z0-9][A-Za-z0-9_-]{0,62}$")
# Unified routing brain phase C (K-C5): a HOMELESS --create delivery asks the
# routing brain (`pa route-filing`) where it belongs when
# voice_inbox.filing_placement is 'shadow' or 'live'.
FILING_BRAIN_TIMEOUT_S = 150
FILING_PLACEMENT_KINDS = ("join", "place", "bucket", "none")


def mint_task_id() -> str:
    """`vi-<12 hex>` — same shape as ledger.ts's mintTaskId, minted by this writer."""
    return "vi-" + secrets.token_hex(6)


def resolve_tenant(conn) -> str:
    """Resolve the tenant this deliverable belongs to (A-D13's pinned order),
    then verify the id exists in the tenants table — fail() loud otherwise."""
    tenant_id = (os.environ.get("PA_VOICE_INBOX_TENANT") or "").strip()
    # Member role (C32): only the member's OWN tenant, never the operator-id
    # or single-row fallbacks below (refuses when the env tenant is missing).
    member_own = _member_tenant_guard.member_tenant()
    if member_own:
        _member_tenant_guard.guard_own_tenant(member_own, conn)
        tenant_id = member_own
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
        # Account isolation C33 sibling (2026-11-23): the table fallback names
        # the ONE operator-role tenant, never "the only row" — a machine card
        # must never land in a member's account. A ledger whose tenants table
        # has no role column cannot prove a role and fails closed.
        try:
            rows = conn.execute(
                "SELECT tenant_id FROM tenants WHERE role = 'operator'").fetchall()
        except sqlite3.OperationalError:
            rows = []
        if len(rows) == 1:
            tenant_id = rows[0]["tenant_id"]
        else:
            fail("cannot resolve the voice-inbox tenant for --create: set "
                 "PA_VOICE_INBOX_TENANT or PA_OPERATOR_USER_ID (the tenants "
                 f"table holds {len(rows)} operator-role rows, not exactly one)")
    if not TENANT_ID_RE.match(tenant_id):
        fail(f"resolved tenant id {tenant_id!r} is malformed — expected t-<principal id> "
             "(PA_VOICE_INBOX_TENANT / PA_OPERATOR_USER_ID)")
    exists = conn.execute(
        "SELECT 1 FROM tenants WHERE tenant_id = ?", (tenant_id,)).fetchone()
    if exists is None:
        fail(f"tenant {tenant_id} has no row in the tenants table — the "
             "resolved id must name an existing voice-inbox tenant")
    return tenant_id


def read_filing_placement(pa_home_path: str) -> str:
    """`voice_inbox.filing_placement` (phase-C spec K-C5): 'shadow', 'live' or
    'off'. The same bounded stdlib line-scanner as route_task.py's
    read_mint_policy (no PyYAML): a missing file,
    block or key reads 'off' silently; an invalid value warns once ('[WARN]'
    + 'filing_placement') and reads 'off'. Never raises."""
    path = os.path.join(pa_home_path, "config.yaml")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return "off"
    in_block = False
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
        if stripped.startswith("filing_placement:"):
            value = stripped[len("filing_placement:"):].strip()
            hash_idx = value.find("#")
            if hash_idx != -1:
                value = value[:hash_idx].strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            if value in ("shadow", "live"):
                return value
            print(f"[WARN] voice_inbox.filing_placement: invalid value {value!r}; defaulting to off",
                  file=sys.stderr)
            return "off"
    return "off"


def filing_brain_command() -> list[str] | None:
    """argv prefix of the routing brain's filing ask. PA_ROUTE_FILING_CMD (a
    JSON array of non-empty strings — the test seam) wins; else
    `pa route-filing`. None = nothing to run."""
    raw = (os.environ.get("PA_ROUTE_FILING_CMD") or "").strip()
    if raw:
        try:
            value = json.loads(raw)
        except ValueError:
            return None
        if isinstance(value, list) and value and all(isinstance(v, str) and v for v in value):
            return list(value)
        return None
    exe = shutil.which("pa")
    return [exe, "route-filing"] if exe else None


def run_bounded(argv: list, timeout_s: float) -> "subprocess.CompletedProcess":
    """subprocess.run(capture_output, text) whose timeout is a REAL bound on
    Windows. `pa` there is an npm `.cmd` shim (cmd.exe -> node): run(timeout=)
    kills only cmd.exe, then blocks in communicate() until the node grandchild
    closes the inherited pipes. So: stdout/stderr go to temp FILES (no pipe a
    survivor can hold open) and a timeout kills the whole tree — `taskkill /T`
    BEFORE `proc.kill()`, else the grandchildren orphan. Raises
    subprocess.TimeoutExpired like run()."""
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    out_path = err_path = None
    try:
        ofd, out_path = tempfile.mkstemp(suffix=".out", prefix="pa-filing-")
        efd, err_path = tempfile.mkstemp(suffix=".err", prefix="pa-filing-")
        with os.fdopen(ofd, "wb") as out_f, os.fdopen(efd, "wb") as err_f:
            proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out_f, stderr=err_f,
                                    creationflags=flags)
            try:
                proc.wait(timeout=timeout_s)
            except subprocess.TimeoutExpired:
                if os.name == "nt":
                    try:
                        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       timeout=10, check=False, creationflags=flags)
                    except Exception:  # noqa: BLE001 — best effort; proc.kill() follows
                        pass
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
                raise
        with open(out_path, "rb") as handle:
            stdout = handle.read().decode("utf-8", errors="replace")
        with open(err_path, "rb") as handle:
            stderr = handle.read().decode("utf-8", errors="replace")
        return subprocess.CompletedProcess(argv, proc.returncode, stdout, stderr)
    finally:
        for path in (out_path, err_path):
            if path and os.path.exists(path):
                try:
                    os.unlink(path)
                except OSError:
                    pass


def ask_filing_placement(title: str, short: str, skill: str, dry_run: bool = False,
                         tenant_id: str | None = None) -> dict:
    """One routing-brain ask for a homeless deliverable (phase-C spec §2.7):
    runs `pa route-filing --payload-file <tmp> [--dry-run]` and returns a
    normalized dict {"kind", "rung"[, "conversation_id" | "area_key"]}.
    `dry_run` MUST be true whenever the mode is 'shadow': §2.7's `--dry-run` is
    the only thing that stops a `new_area` answer from writing a real
    `area_proposed` topic event, and "shadow = record only" is what
    config.example.yaml promises the operator. `tenant_id` (account-isolation
    WP-18/C21b, 2026-11-26) rides the payload as `tenantId` when non-empty —
    the ask only ever spawns for an operator, and route-filing scopes its
    candidates to that tenant. Never raises: any
    failure returns {"kind": "none", "rung": 3, "reason": <why>} after one
    [WARN] line on stderr."""
    def unavailable(why: str) -> dict:
        print(f"[WARN] --create: filing placement unavailable ({why}); keeping a new conversation",
              file=sys.stderr)
        return {"kind": "none", "rung": 3, "reason": why}

    prefix = filing_brain_command()
    if prefix is None:
        return unavailable("pa-not-found")
    timeout_s = FILING_BRAIN_TIMEOUT_S
    raw_timeout = (os.environ.get("PA_ROUTE_FILING_TIMEOUT_S") or "").strip()
    if raw_timeout.isdigit() and int(raw_timeout) > 0:
        timeout_s = int(raw_timeout)
    payload_path = None
    try:
        fd, payload_path = tempfile.mkstemp(suffix=".json", prefix="pa-filing-")
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            payload = {"title": title, "short": short, "skill": skill}
            if tenant_id:
                payload["tenantId"] = tenant_id
            json.dump(payload, handle, ensure_ascii=False)
        proc = run_bounded(prefix + ["--payload-file", payload_path] + (["--dry-run"] if dry_run else []),
                           timeout_s)
    except subprocess.TimeoutExpired:
        return unavailable("timeout")
    except Exception as exc:  # noqa: BLE001 — a placement failure never fails the deliverable
        return unavailable(f"spawn-failed: {exc}")
    finally:
        if payload_path and os.path.exists(payload_path):
            try:
                os.unlink(payload_path)
            except OSError:
                pass
    lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
    if proc.returncode != 0 or not lines:
        return unavailable(f"exit-{proc.returncode}")
    try:
        data = json.loads(lines[-1])
    except ValueError:
        return unavailable("invalid-reply")
    if not isinstance(data, dict):
        return unavailable("invalid-reply")
    placement = data.get("placement")
    rung = data.get("rung")
    if (data.get("ok") is not True or isinstance(rung, bool) or rung not in (1, 2, 3)
            or not isinstance(placement, dict) or placement.get("kind") not in FILING_PLACEMENT_KINDS):
        return unavailable("invalid-reply")
    kind = placement["kind"]
    if kind == "join":
        # Operator ruling 2026-10-21: a homeless machine filing never attaches to an existing
        # conversation (the Daily brief landed inside the ACS thread). The judge's join is
        # evidence only. Refusing here also covers an older `pa route-filing` build that still
        # answers join.
        print("[INFO] --create: filing join refused (machine deliverables never join an "
              "existing conversation); keeping a new conversation", file=sys.stderr)
        return {"kind": "none", "rung": rung, "reason": "join-refused"}
    if kind == "place":
        key = placement.get("areaKey")
        if not isinstance(key, str) or HOME_TOPIC_RE.fullmatch(key) is None:
            return unavailable("invalid-reply")
        chat_s, _, thread_s = key.rpartition("_")
        return {"kind": "place", "rung": rung, "area_key": f"{int(chat_s)}_{int(thread_s)}"}
    return {"kind": kind, "rung": rung}


def run_create(args: argparse.Namespace) -> None:
    """Execute the --create path (post-parse legality is all checked by the
    caller): mint + write a born-done/failed skill deliverable in one
    transaction, page (unless --quiet / always on failure), emit the JSON ack."""
    # Machine-noise gate (operator directive 2026-12-06): a card the shared
    # classifier names is NEVER minted — no row, no filing ask, no page. The
    # caller gets a success ack carrying `suppressed`, so every producer reads
    # it as delivered (no retry storm, no failure escalation); the rule is on
    # stderr and in the ack. PA_MACHINE_NOISE_GATE=0 turns the gate off (the
    # can-fail test seam and the one-off override).
    noise_rule = (None if os.environ.get("PA_MACHINE_NOISE_GATE") == "0"
                  else machine_noise.classify(args.skill, args.title))
    if noise_rule is not None:
        print(f"[INFO] --create: card not created — machine noise ({noise_rule}): "
              f"skill={args.skill!r} title={args.title!r}", file=sys.stderr)
        emit({"suppressed": "machine-noise", "rule": noise_rule})
        return
    # 1. --long-file reads before anything else can fail (fail() on OSError,
    #    non-empty after strip — an empty file is an authoring mistake).
    file_text: str | None = None
    if args.long_file:
        try:
            with open(args.long_file, "r", encoding="utf-8") as fh:
                file_text = fh.read()
        except OSError as exc:
            fail(f"--long-file: cannot read {args.long_file}: {exc}")
        if not file_text.strip():
            fail(f"--long-file: {args.long_file} is empty")
    result_text = (args.long or file_text or "").strip()
    # The same presentation gate the completion mode applies to --summary: a
    # skill deliverable's card renders markdown the same way (2026-09-23).
    flat_refusal = flat_prose_refusal(result_text)
    if flat_refusal:
        fail(flat_refusal)

    # Secret leak guard: check if any vault secret appears in answer texts
    if check_secret_leak(args):
        refuse_secret_leak()

    # 2. skill + request_text verbatim (the title IS the request — unclamped).
    skill = args.skill
    request_text = args.title
    reason = (args.reason or "").strip()
    # --home-topic canonicalizes to "<int>_<int>" before storage: a zero-padded
    # key passes HOME_TOPIC_RE yet would write a routed_to no reply could ever
    # resolve to (the registry keys topics unpadded) — an unreachable home lane.
    home_topic = None
    if args.home_topic is not None:
        chat_s, _, thread_s = args.home_topic.rpartition("_")
        home_topic = f"{int(chat_s)}_{int(thread_s)}"
    # Origin attach (S1/S3/S4): an explicit --origin-task wins; otherwise the
    # first vi-<12 hex> id embedded in the title (title-embedded origin).
    origin_title_match = ORIGIN_TASK_IN_TITLE_RE.search(args.title)
    origin_id = args.origin_task or (
        origin_title_match.group(0) if origin_title_match else None)

    # Phase C (unified routing brain, K-C5): a HOMELESS deliverable (no
    # --origin-task, no title-embedded origin, no --home-topic) asks the
    # routing brain where it belongs — BEFORE the write transaction (a
    # subprocess never runs inside BEGIN IMMEDIATE). 'shadow' asks and records
    # only; 'live' realizes join/place below. Homed deliverables attach
    # deterministically and never ask; completions (--task) never reach here.
    filing_placement = None
    if origin_id is None and home_topic is None:
        filing_mode = read_filing_placement(pa_home())
        if filing_mode != "off":
            # Account-isolation WP-9 (C21a reorder, 2026-11-26): the ask now
            # follows a READ-ONLY tenant resolve — the routing brain only
            # ever sees an operator's deliverable, and a member's homeless
            # card keeps a new conversation with nothing spawned. Any fault
            # reading the role (missing ledger/table/row) fails closed to
            # 'member' — the inverse failure is a leak. The write
            # transaction's own resolve_tenant below stays as is.
            pre_role = "member"
            pre_tenant_id: str | None = None
            ro_conn = None
            try:
                ledger_file = ledger_path()
                if os.path.exists(ledger_file):
                    ro_conn = sqlite3.connect(f"file:{ledger_file}?mode=ro",
                                              uri=True, timeout=3)
                    ro_conn.row_factory = sqlite3.Row
                    pre_tenant_id = resolve_tenant(ro_conn)
                    pre_role = topic_ownership.tenant_role(ro_conn, pre_tenant_id)
            except sqlite3.Error:
                pre_role = "member"  # fail closed
            finally:
                if ro_conn is not None:
                    ro_conn.close()
            # 'shadow' passes --dry-run: a new_area answer must not write a real
            # area_proposed topic event from a mode whose whole promise is
            # "record only" (C12's config.example.yaml line says so).
            if pre_role == "operator":
                decision = ask_filing_placement(args.title, args.short or "", skill,
                                                 filing_mode != "live",
                                                 tenant_id=pre_tenant_id)
                if filing_mode == "live":
                    filing_placement = decision
                else:
                    print(f"[INFO] --create: filing placement (shadow): {json.dumps(decision, sort_keys=True)}",
                          file=sys.stderr)

    conn = open_ledger()
    try:
        # 3. Stale-schema probe BEFORE any table read: a pre-v17 ledger rejects
        #    source='skill' at the CHECK — name the recovery instead of dying
        #    on the constraint. Ordering matters: resolve_tenant's tenants
        #    lookup would raise an uncaught OperationalError on a torn ledger
        #    that has tasks but no tenants table.
        schema_v = conn.execute("PRAGMA user_version").fetchone()[0]
        if schema_v < CREATE_SCHEMA_MIN:
            fail(f"ledger is schema v{schema_v} — restart the voice-inbox server "
                 f"to migrate to v{CREATE_SCHEMA_MIN} (--create requires source='skill')")
        # 4. Tenant resolution (A-D13) — verify the row exists, never guess.
        tenant_id = resolve_tenant(conn)
        # 5. Mint the id.
        task_id = mint_task_id()
        # 6. Attachments copy BEFORE the transaction (the completion path's
        #    ordering): every path must exist up front — a missing one fails
        #    side-effect-free — and a later refusal keeps the copies as evidence.
        attached = copy_attachments(
            task_id, args.attach or [],
            os.path.join(pa_home(), "voice-inbox", "files"))
        ts = now_iso()
        with conn:
            begin_immediate(conn)
            # 6b. Origin attach resolution (S1/S3/S4): read inside the write
            # transaction so the origin row can't move underneath this insert.
            # No origin requested -> today's self-rooted values, unchanged.
            origin_attached = False
            filing_joined = False
            if origin_id is not None:
                origin_row = conn.execute(
                    "SELECT task_id, conversation_id, routed_to FROM tasks"
                    " WHERE task_id = ? AND tenant_id = ?",
                    (origin_id, tenant_id)).fetchone()
                if origin_row is not None:
                    origin_attached = True
                    conversation_id = origin_row["conversation_id"]
                    routed_to = origin_row["routed_to"] or home_topic
                else:
                    print(f"[WARN] --create: origin task {origin_id} not found; "
                          "minting a new conversation", file=sys.stderr)
                    conversation_id = task_id
                    routed_to = home_topic
            else:
                conversation_id = task_id
                routed_to = home_topic
                # Phase C: the routing brain placed this homeless deliverable
                # (voice_inbox.filing_placement: live). A place homes a new
                # conversation to the area. The join branch below is unreachable
                # while ask_filing_placement refuses every join (operator ruling
                # 2026-10-21).
                if filing_placement is not None and filing_placement["kind"] == "join":
                    # Root-lineage order (WP-5/WP-9, 2026-11-14; deep-recheck
                    # F1): the join takes the ROOT's routed_to, never the
                    # newest member's — NULL/empty skipped so the home_topic
                    # default above stands.
                    joined = conn.execute(
                        "SELECT conversation_id, routed_to FROM tasks"
                        " WHERE tenant_id = ? AND task_id = ?"
                        " AND routed_to IS NOT NULL AND routed_to != ''",
                        (tenant_id, filing_placement["conversation_id"])).fetchone()
                    if joined is not None:
                        filing_joined = True
                        conversation_id = joined["conversation_id"]
                        routed_to = joined["routed_to"]
                elif filing_placement is not None and filing_placement["kind"] == "place":
                    routed_to = filing_placement["area_key"]
                # Account-isolation WP-9 (§3.9.6, 2026-11-26): the card's
                # routed_to never names another account's row — a target the
                # card's account does not own is REPLACED by the inbox key
                # (never an error); the card's own reason text is unchanged.
                if routed_to:
                    routed_to, _, _ = topic_ownership.enforce_topic_ownership(
                        routed_to, "",
                        topic_ownership.tenant_role(conn, tenant_id),
                        tenant_id, pa_home())
            # 7a. The 24h duplicate guard: a re-fired cron run must not
            # double-deliver the same card. Success keys on the answer body;
            # failure keys on skill+title (no result text exists).
            # datetime(created_at) normalizes the ISO 'T...Z' stamps this
            # writer produces — comparing them RAW against datetime('now',
            # '-24 hours')'s space-separated form makes 'T' > ' ' win, so any
            # row stamped on the cutoff DATE would count as inside the window
            # (stretching the guard to ~48h).
            if args.occurrence_key:
                # G1/G2 orchestrator amendment (2026-09-28, binding): occurrence-key
                # dedup joins the task.received event's payload_json instead of a
                # ledger column (the live tree already claims schema v18 for an
                # unrelated column, attachment_download_tokens) -- a stronger
                # identity than title/body, so it REPLACES that guard for this
                # call rather than merging with it. No time window: an occurrence
                # key is caller-composed from a calendar slot that never recurs.
                # State-scoped (failed vs done) so a failed occurrence never
                # blocks its own later success.
                occurrence_state = "failed" if args.failed else "done"
                dup = conn.execute(
                    "SELECT t.task_id FROM tasks t JOIN events e ON"
                    " e.task_id = t.task_id AND e.tenant_id = t.tenant_id"
                    " AND e.kind = 'task.received'"
                    " WHERE t.tenant_id = ? AND t.source = 'skill' AND t.skill = ?"
                    " AND t.state = ?"
                    " AND json_extract(e.payload_json, '$.occurrence_key') = ? LIMIT 1",
                    (tenant_id, skill, occurrence_state, args.occurrence_key)).fetchone()
                if dup is not None and not args.force:
                    fail(f"duplicate skill deliverable for occurrence "
                         f"{args.occurrence_key}: {dup['task_id']}; pass --force to "
                         "record anyway")
            else:
                if args.failed:
                    dup = conn.execute(
                        "SELECT task_id FROM tasks WHERE tenant_id = ? AND source = 'skill'"
                        " AND skill = ? AND request_text = ? AND state = 'failed'"
                        " AND datetime(created_at) > datetime('now', '-24 hours') LIMIT 1",
                        (tenant_id, skill, request_text)).fetchone()
                else:
                    dup = conn.execute(
                        "SELECT task_id FROM tasks WHERE tenant_id = ? AND source = 'skill'"
                        " AND skill = ? AND request_text = ? AND COALESCE(result_summary, '') = ?"
                        " AND datetime(created_at) > datetime('now', '-24 hours') LIMIT 1",
                        (tenant_id, skill, request_text, result_text)).fetchone()
                if dup is not None and not args.force:
                    fail(f"duplicate skill deliverable within 24h: {dup['task_id']}; "
                         "pass --force to record anyway")
            # 7b. The born-done/failed row (A-D9: worker_* provenance stamped at
            #     create so LLM-workered skills show honest answer provenance).
            #     --worker-cli present -> ALL THREE values come from the flags
            #     and env is ignored (atomic; a flag-cli + env-model mix would
            #     lie). Absent -> the PA_WORKER_* env path, unchanged.
            if args.worker_cli:
                worker_cli = args.worker_cli.strip()
                worker_model = (args.worker_model or "").strip() or None
                worker_effort = (args.worker_effort or "").strip() or None
            else:
                worker_cli = (os.environ.get("PA_WORKER_CLI") or "").strip() or None
                worker_model = (os.environ.get("PA_WORKER_MODEL") or "").strip() or None
                worker_effort = (os.environ.get("PA_WORKER_EFFORT") or "").strip() or None
            if args.failed:
                conn.execute(
                    "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
                    " state, routed_to, result_summary, result_short, suggested_items,"
                    " worker_cli, worker_model, worker_effort, skill, created_at, updated_at,"
                    " conversation_id)"
                    " VALUES (?, ?, 'skill', NULL, ?, 'failed', ?, NULL, NULL, NULL,"
                    " ?, ?, ?, ?, ?, ?, ?)",
                    (task_id, tenant_id, request_text, routed_to,
                     worker_cli, worker_model, worker_effort, skill, ts, ts, conversation_id))
            else:
                suggested_items = sanitize_suggested_items(args.suggest)
                conn.execute(
                    "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
                    " state, routed_to, result_summary, result_short, suggested_items,"
                    " worker_cli, worker_model, worker_effort, skill, created_at, updated_at,"
                    " conversation_id)"
                    " VALUES (?, ?, 'skill', NULL, ?, 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (task_id, tenant_id, request_text, routed_to, result_text,
                     args.short or None,
                     json.dumps(suggested_items, ensure_ascii=False) if suggested_items else None,
                     worker_cli, worker_model, worker_effort, skill, ts, ts, conversation_id))
            # 7c. The event pair, same transaction, writer-minted ref_ids.
            received_payload = {"source": "skill", "chars": len(request_text), "skill": skill}
            if args.machine_turn:
                received_payload["origin"] = "system"
                # WP-L (2026-11-06): the user-readable trigger summary on the
                # hidden machine card — same payload key and sanitizer as
                # create_conversation_task.py (twin copy, pinned byte-equal).
                card_trigger = sanitize_trigger_summary(args.trigger_summary)
                if card_trigger:
                    received_payload["trigger"] = card_trigger
            if args.occurrence_key:
                received_payload["occurrence_key"] = args.occurrence_key
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                " VALUES (?, ?, ?, 'task.received', NULL, ?, ?)",
                (tenant_id, task_id, make_ref_id(),
                 json.dumps(received_payload, ensure_ascii=False), now_iso()))
            outcome_payload: dict
            if args.failed:
                outcome_payload = {"reason": reason, "skill": skill}
                if args.glance:
                    outcome_payload["glance"] = True
                outcome_kind = "task.failed"
            else:
                outcome_payload = {"result_chars": len(result_text)}
                if attached:
                    outcome_payload["attachments"] = [name for name, _ in attached]
                if suggested_items:
                    outcome_payload["suggested_items"] = suggested_items
                if args.glance:
                    outcome_payload["glance"] = True
                outcome_payload["skill"] = skill
                outcome_kind = "task.completed"
            outcome_ref = make_ref_id()
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                " VALUES (?, ?, ?, ?, NULL, ?, ?)",
                (tenant_id, task_id, outcome_ref, outcome_kind,
                 json.dumps(outcome_payload, ensure_ascii=False), now_iso()))
            # 7d. Conversation meta: a GUEST delivery writes nothing — D3
            #     (2026-11-16, incident vi-51d188bc3d73): a guest card does not
            #     name the house. `origin_attached` and `filing_joined`
            #     deliveries write NOTHING to conversation_meta (no title, not
            #     even title_if_absent); naming belongs to the work side. The
            #     old title_if_absent backfill seeded a never-dispatched
            #     conversation's title with the attached watchdog card's
            #     machine alert text. Self-rooted only: a failed conversation
            #     still needs its title; a completed one takes title/recap/next
            #     (absent --next clears).
            if not origin_attached and not filing_joined:
                if args.failed:
                    set_conversation_meta(conn, conversation_id, tenant_id, ts, title=args.title)
                else:
                    set_conversation_meta(conn, conversation_id, tenant_id, ts, title=args.title,
                                          recap=args.recap, next_action=args.next)
    finally:
        conn.close()

    # 8. Attention: success pages unless --quiet; a failure ALWAYS pages
    #    (--quiet + --failed is a parser error upstream).
    if args.failed:
        fire_attention_ping(args.title, reason[:140])
    elif not args.quiet:
        fire_attention_ping(args.title, (args.short or args.title)[:140])

    # 9. The JSON ack — same shape family as the completion path.
    result: dict = {"task_id": task_id,
                    "state": "failed" if args.failed else "done",
                    "ref_id": outcome_ref}
    if attached:
        result["attachments"] = [name for name, _ in attached]
        result["attachment_paths"] = [path for _, path in attached]
    if origin_id is not None:
        result["conversation_id"] = conversation_id
        result["origin"] = "attached" if origin_attached else "not-found"
    if filing_placement is not None:
        realized = ("join" if filing_joined
                    else "none" if filing_placement["kind"] == "join"
                    else filing_placement["kind"])
        result["placement"] = {"kind": realized, "rung": filing_placement["rung"]}
        if filing_joined:
            result["conversation_id"] = conversation_id
    emit(result)


# ---------------------------------------------------------------------------
# One completion closes the turn (phase B, 2026-10-21, D8). A multi-id
# dispatch writes a turn marker on every member (`task_steer.py turn`: a
# `task.progress` row carrying {"turn_group", "turn_tasks"}); the worker's
# single reply answers all of them, so its ONE completion closes the turn.
# Every other member still `routed|running` moves to `done` in the SAME
# transaction with the answer copied onto its ROW (OD-4 a) — stale shells,
# list previews, the Telegram mirror, the share page and check_routed_work.py
# then show the answer without re-reading the anchor. Since 2026-11-02
# (fulfillment audit) a member already `failed` — its own dispatch died
# before the anchor's completion — is closed done too, gated on its own
# newest turn marker carrying the SAME group, so state=failed means
# genuinely unanswered (flag forward, no history rewritten). Since 2026-11-05
# (combined-turn drop incident) closure VERIFIES per-member coverage: a
# member is COVERED iff it has at least one worker-authored `task.progress`
# event whose payload parses as a JSON object carrying NONE of the system
# marker keys `turn_group`, `steer_outcome`, `landed` (real worker step rows
# from `task_telemetry.py` carry `{"step": ...}` plus optional worker/
# sub_worker keys), AND whose event `ts` is strictly NEWER than the member's
# coverage floor — the ts of the member's own newest `turn_group` marker row;
# when the member has no own marker, fall back to the ts of the CALLER's
# newest `turn_group` marker. Progress from an earlier turn never counts.
# An `awaiting_input` member is NEVER closed (its question would be dropped)
# and a member that moved or raced is skipped with one stderr line: a member
# never fails the caller's completion. Conversation meta, the attention page
# and ask expiry stay caller-only (unchanged). 2026-11-08 (t68 incident): the
# lifecycle `started` row (written by `task_telemetry.py start` for every
# dispatch) and system resume/queue/switch notes are NOT coverage — see
# SYSTEM_PROGRESS_STEPS; otherwise a member counts as answered the moment its
# worker starts and an unanswered question is closed with the anchor's answer.
# ---------------------------------------------------------------------------
def newest_turn_marker(conn, task_id: str) -> dict | None:
    """The task's newest turn-group marker payload (a `task.progress` event
    whose payload carries a string `turn_group`), or None. Twin of
    task_steer.py's newest_turn_marker (its write side)."""
    rows = conn.execute(
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
        " AND payload_json LIKE '%\"turn_group\"%'"
        " ORDER BY event_id DESC", (task_id,)).fetchall()
    for row in rows:
        try:
            payload = json.loads(row[0])
        except (TypeError, ValueError):
            continue
        if isinstance(payload, dict) and isinstance(payload.get("turn_group"), str):
            return payload
    return None


def newest_turn_marker_ts(conn, task_id: str) -> str | None:
    """The ts of the task's newest `task.progress` event whose payload carries
    a string `turn_group`, or None. Uses the ledger's `now_iso()` format
    (ISO-8601 with milliseconds and `+00:00` → `Z` suffix)."""
    row = conn.execute(
        "SELECT ts FROM events WHERE task_id = ? AND kind = 'task.progress'"
        " AND payload_json LIKE '%\"turn_group\"%'"
        " ORDER BY event_id DESC LIMIT 1", (task_id,)).fetchone()
    return row[0] if row is not None else None


# System-authored `task.progress` rows that carry a `step` key but are NOT
# worker answers (2026-11-08). Exact step texts; writers:
#   "started"  — scripts/task_telemetry.py `start` (step default, ~line 788)
#   resume note — pa/src/lib/lane-engine/close-resume.ts CLOSE_RESUME_PROGRESS_NOTE
#     (posted via src/pwa-thread-adapter.ts progressTask -> task_telemetry.py)
#   collapse note — pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts
#     COLLAPSE_PROGRESS_STEP
#   parked note — a retired lane-executor step that old ledger rows still carry
#   retry note — pa close-resume.ts buildRetryProgressNote (dynamic; regex below)
# Rows carrying a `worker_switch` key (task_telemetry.py HOP_REASON_STEPS /
# WORKER_SWITCH_* hop notes) are skipped via SYSTEM_PROGRESS_KEYS. Queued
# notes (src/lane-ledger-sync.ts) already carry `steer_outcome`.
SYSTEM_PROGRESS_STEPS = frozenset({
    "started",
    "Picking this back up: the last attempt stopped before it recorded an answer,"
    " so the assistant is finishing it now.",
    "Every helper is out of quota right now — your request keeps its place and"
    " runs the moment one frees up.",
    # parked behind a tracked run (retired lane-executor step; old rows keep it)
    "handed over to the background build; will wake on completion",
})
# Try-again retry line (pa close-resume.ts buildRetryProgressNote, posted to
# every turn member by src/pwa-thread-adapter.ts); the model/helper name is
# dynamic, so match the full-string shape rather than a literal.
SYSTEM_PROGRESS_RETRY_RE = re.compile(
    r"Trying again (?:with a different helper(?:: .+)?|on a different model: .+)\.",
    re.DOTALL)
SYSTEM_PROGRESS_KEYS = ("turn_group", "steer_outcome", "landed", "worker_switch")


def member_covered(conn, member_id: str, floor_ts: str | None) -> bool:
    """Return True iff the member has at least one worker-authored
    `task.progress` event (payload is a JSON object with NONE of the system
    marker keys `turn_group`, `steer_outcome`, `landed`) whose ts is strictly
    newer than `floor_ts`. The ts comparison is done as ISO strings in the
    ledger's `now_iso()` format (microsecond `+00:00` → `Z`), which is safe
    for lexical comparison because all writers use the same format."""
    if floor_ts is None:
        return False
    rows = conn.execute(
        "SELECT ts, payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
        " ORDER BY event_id DESC", (member_id,)).fetchall()
    for row in rows:
        ts, payload_json = row[0], row[1]
        # Strictly newer than floor_ts (ISO string comparison works because
        # all writers use now_iso() format: YYYY-MM-DDTHH:MM:SS.mmmZ)
        if ts <= floor_ts:
            continue
        try:
            payload = json.loads(payload_json)
        except (TypeError, ValueError):
            continue
        if not isinstance(payload, dict):
            continue
        # Skip system marker rows
        if any(k in payload for k in SYSTEM_PROGRESS_KEYS):
            continue
        # Skip system lifecycle/resume steps (2026-11-08): not worker answers
        step = payload.get("step")
        if isinstance(step, str) and (step in SYSTEM_PROGRESS_STEPS
                                      or SYSTEM_PROGRESS_RETRY_RE.fullmatch(step)):
            continue
        # Real worker step rows carry {"step": ...} plus optional worker/sub_worker
        if "step" in payload:
            return True
    return False


COVERAGE_DECLARED_STEP = "Answered together with your other messages in one reply"
UNCOVERED_EXCERPT_MAX = 100


def record_coverage_declaration(conn, member_id: str, caller_id: str,
                                step: str = COVERAGE_DECLARED_STEP) -> None:
    """Write the worker-authored coverage marker on a batch member: ONE
    `task.progress` row `{step, coverage_declared_by}` inside the caller's open
    transaction (a `task_telemetry.py` subprocess would hit our own write lock).
    It carries none of SYSTEM_PROGRESS_KEYS, so `member_covered` counts it, and
    its ts (now) is newer than the member's turn marker."""
    tenant = conn.execute("SELECT tenant_id FROM tasks WHERE task_id = ?",
                          (member_id,)).fetchone()[0]
    conn.execute(
        "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
        " VALUES (?, ?, ?, 'task.progress', NULL, ?, ?)",
        (tenant, member_id, make_ref_id(),
         json.dumps({"step": step, "coverage_declared_by": caller_id},
                    ensure_ascii=False), now_iso()))


def uncovered_refusal(conn, caller_id: str, members: list[str]) -> str:
    """The refusal naming every still-live member the reply does not cover,
    with an excerpt of its request, and the exits (declare it or leave it)."""
    lines = []
    for member in members:
        text = conn.execute("SELECT request_text FROM tasks WHERE task_id = ?",
                            (member,)).fetchone()[0] or ""
        excerpt = " ".join(text.split())
        if len(excerpt) > UNCOVERED_EXCERPT_MAX:
            excerpt = excerpt[:UNCOVERED_EXCERPT_MAX].rstrip() + "..."
        lines.append(f'{member} ("{excerpt}")')
    ids = " ".join(f"--covers {m}" for m in members)
    return ("batched turn: this reply closes the whole batch, but these messages are "
            f"not covered by it - {'; '.join(lines)}. Nothing was written. Resolve each "
            "one and run task_complete.py again: if your reply answers it, add "
            f"{ids} (or --covers-all for every message of the batch); if it does NOT, "
            "add --uncovered <id> so it stays open for its own answer, or answer it "
            "first with its own task_telemetry.py --step note")


PARKED_FOLLOWUP_STATES = ("new", "deciding", "decided", "queued", "redirect_waiting")


def _has_followups_table(conn) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='followups'"
    ).fetchone() is not None


def _describe_ignored_cover_id(conn, caller_id: str, target_id: str) -> str:
    """Explain why `target_id` was neither a batch member nor a parked follow-up."""
    if target_id == caller_id:
        return "is the closing task itself"
    caller = conn.execute(
        "SELECT tenant_id, conversation_id FROM tasks WHERE task_id = ?",
        (caller_id,),
    ).fetchone()
    row = conn.execute(
        "SELECT tenant_id, conversation_id, state, worker_dispatch_id"
        " FROM tasks WHERE task_id = ?",
        (target_id,),
    ).fetchone()
    if row is None:
        return "task not found"
    if caller is None or row[0] != caller[0] or not caller[1] or row[1] != caller[1]:
        return "not a waiting message of this conversation"
    if row[2] not in ("received", "routed"):
        return f"state is {row[2]}"
    if row[3] is not None:
        return "already has a worker dispatch"
    if not _has_followups_table(conn):
        return "no followups table"
    fu = conn.execute(
        "SELECT state FROM followups WHERE tenant_id = ? AND task_id = ?",
        (caller[0], target_id),
    ).fetchone()
    if fu is None:
        return "no follow-up queue row"
    if fu[0] not in PARKED_FOLLOWUP_STATES:
        return f"follow-up state is {fu[0]}"
    return "not a waiting message of this conversation"


def close_parked_followups(conn, caller_id: str,
                           declared_covers: list[str],
                           ) -> tuple[list[str], list[str]]:
    """Close explicit `--covers` ids that are still parked follow-ups of the
    caller's conversation, returning `(parked_closed, remaining)`.

    Call inside the caller's open transaction right AFTER the caller's own
    `done` transition and BEFORE `close_turn_members`. Only explicit ids are
    considered (`--covers-all` never touches parked follow-ups). Any id that is
    not a waiting parked follow-up (same tenant and conversation, state
    `received` or `routed` with `worker_dispatch_id IS NULL`, and a `followups`
    row in `new|deciding|decided|queued|redirect_waiting`) stays in `remaining`
    in order for `close_turn_members`.
    """
    if not declared_covers:
        return [], []
    if not _has_followups_table(conn):
        return [], list(declared_covers)
    caller = conn.execute(
        "SELECT tenant_id, conversation_id, result_summary, result_short,"
        " result_structured, suggested_items"
        " FROM tasks WHERE task_id = ?",
        (caller_id,),
    ).fetchone()
    if caller is None:
        return [], list(declared_covers)
    caller_tenant, caller_conv = caller[0], caller[1]
    member_sets = [
        ("result_summary = ?", caller[2]),
        ("result_short = ?", caller[3]),
        ("result_structured = ?", caller[4]),
        ("suggested_items = ?", caller[5]),
    ]
    parked_closed: list[str] = []
    remaining: list[str] = []
    seen: set[str] = set()
    for member in declared_covers:
        if member in seen:
            continue
        seen.add(member)
        if member == caller_id:
            remaining.append(member)
            continue
        row = conn.execute(
            "SELECT tenant_id, conversation_id, state, worker_dispatch_id"
            " FROM tasks WHERE task_id = ?",
            (member,),
        ).fetchone()
        if (row is None or row[0] != caller_tenant or not caller_conv
                or row[1] != caller_conv or row[2] not in ("received", "routed")
                or row[3] is not None):
            remaining.append(member)
            continue
        fu = conn.execute(
            "SELECT state FROM followups WHERE tenant_id = ? AND task_id = ?",
            (caller_tenant, member),
        ).fetchone()
        if fu is None or fu[0] not in PARKED_FOLLOWUP_STATES:
            remaining.append(member)
            continue
        record_coverage_declaration(conn, member, caller_id)
        try:
            transition_task(
                conn, member, "done", "task.completed",
                {"answered_in": caller_id, "covered_while_parked": True},
                sets=member_sets,
                allow_parked_followup=True,
            )
        except SystemExit:
            print(f"task_complete.py: parked follow-up {member} changed state; skipped",
                  file=sys.stderr)
            continue
        parked_closed.append(member)
    return parked_closed, remaining


def close_turn_members(conn, caller_id: str, covers: list[str] | None = None,
                       covers_all: bool = False,
                       uncovered_ids: list[str] | None = None,
                       uncovered_all: bool = False,
                       ) -> tuple[list[str], list[str]]:
    """Close every other still-live member of the caller's newest turn group,
    verifying per-member coverage.

    Call AFTER the caller's own `done` transition, inside the same
    transaction: the copied values (OD-4 a) are read off the caller's row as
    that transition left it (so a `--short` omitted on this call keeps the
    caller's stored value, and members inherit the same). Returns a tuple
    `(closed, uncovered)` where `closed` are member ids closed `done` with the
    answer copied, and `uncovered` are member ids this reply did NOT close and
    left exactly as they were (a failed member with no coverage, or a live one
    the worker declared `--uncovered`). Members in `awaiting_input` or other
    states are skipped with stderr lines and do not appear in either list.

    Coverage (2026-11-09, "it should fail during the reply itself"): a member
    is covered when the worker declared it (`covers` / `covers_all` -> a
    worker-authored coverage marker written here) or already posted a worker
    step after the turn marker (`member_covered`). A still-live (routed|running)
    member that is neither covered nor declared in `uncovered_ids` makes the
    WHOLE close fail() - the caller's transaction rolls back, nothing is
    written, and the message names each such member and both exits. A member
    is NEVER failed here any more: `failed` is only for real dispatch failures.

    Since 2026-11-02 (fulfillment audit) a member whose own dispatch failed
    BEFORE the anchor's completion is closed done too - through the
    `allow_failed_turn_member` edge and only when its own newest turn marker
    carries the SAME group AND it has coverage (the proof the merged reply
    covers it). Since 2026-11-05 (combined-turn drop incident) a failed
    member with same-group marker but NO coverage stays `failed` -
    state=failed means genuinely unanswered for every consumer.
    """
    marker = newest_turn_marker(conn, caller_id)
    if marker is None:
        if covers or covers_all or uncovered_ids or uncovered_all:
            for tid in dict.fromkeys(covers or []):
                reason = _describe_ignored_cover_id(conn, caller_id, tid)
                print(f"task_complete.py: {caller_id} is not in a batched turn and"
                      f" {tid} was not closed ({reason}); --covers {tid} ignored",
                      file=sys.stderr)
            for tid in dict.fromkeys(uncovered_ids or []):
                print(f"task_complete.py: {caller_id} is not in a batched turn;"
                      f" --uncovered {tid} ignored", file=sys.stderr)
            if covers_all or uncovered_all:
                flags = "/".join(
                    f for f, on in (("--covers-all", covers_all),
                                    ("--uncovered-all", uncovered_all)) if on
                )
                print(f"task_complete.py: {caller_id} is not in a batched turn;"
                      f" {flags} ignored", file=sys.stderr)
        return [], []
    group = marker.get("turn_group")
    turn_tasks = marker.get("turn_tasks")
    if not isinstance(turn_tasks, list):
        print(f"DEBUG close_turn_members({caller_id}): turn_tasks not list", file=sys.stderr)
        return [], []
    ids = [tid for tid in turn_tasks if isinstance(tid, str)]
    if len(ids) < 2 or caller_id not in ids:
        print(f"DEBUG close_turn_members({caller_id}): len(ids)={len(ids)} or caller not in ids", file=sys.stderr)
        return [], []

    declared_covers = set(covers or [])
    declared_uncovered = set(uncovered_ids or [])
    if uncovered_all:
        # The worker-less runtime closer (a dead run's turn) cannot judge
        # coverage: every other member stays exactly as it is.
        declared_uncovered |= {m for m in ids if m != caller_id}
    for named in sorted(declared_covers | declared_uncovered):
        if named == caller_id or named not in ids:
            fail(f"{named} is not a member of this batched turn (group {group}; "
                 f"other members: {', '.join(m for m in ids if m != caller_id)}) - "
                 "--covers/--uncovered take the OTHER messages of the batch")

    # Compute caller's marker ts once
    caller_marker_ts = newest_turn_marker_ts(conn, caller_id)

    answered = conn.execute(
        "SELECT result_summary, result_short, result_structured, suggested_items"
        " FROM tasks WHERE task_id = ?", (caller_id,)).fetchone()
    if answered is None:
        print(f"DEBUG close_turn_members({caller_id}): no answered row", file=sys.stderr)
        return [], []

    member_sets = [
        ("result_summary = ?", answered["result_summary"]),
        ("result_short = ?", answered["result_short"]),
        ("result_structured = ?", answered["result_structured"]),
        ("suggested_items = ?", answered["suggested_items"]),
    ]
    members = [m for m in ids if m != caller_id]
    states: dict[str, str] = {}
    for member in members:
        row = conn.execute("SELECT state FROM tasks WHERE task_id = ?",
                           (member,)).fetchone()
        states[member] = row[0] if row is not None else "missing"

    # Phase 1 - declarations. An explicit --uncovered wins over everything
    # (no marker, no close); --covers / --covers-all write the worker-authored
    # marker on live or failed members (awaiting_input etc. are never touched).
    for member in members:
        if member in declared_uncovered or states[member] not in ("routed", "running", "failed"):
            continue
        if member in declared_covers or covers_all:
            record_coverage_declaration(conn, member, caller_id)

    # Phase 2 - decide BEFORE any member write: a live member without coverage
    # refuses the whole close (rollback erases the phase-1 markers too).
    covered_by_member: dict[str, bool] = {}
    refused: list[str] = []
    for member in members:
        member_marker_ts = newest_turn_marker_ts(conn, member)
        floor_ts = member_marker_ts if member_marker_ts is not None else caller_marker_ts
        covered_by_member[member] = (member not in declared_uncovered
                                     and member_covered(conn, member, floor_ts))
        if (states[member] in ("routed", "running") and member not in declared_uncovered
                and not covered_by_member[member]):
            refused.append(member)
    if refused:
        fail(uncovered_refusal(conn, caller_id, refused))

    # Phase 3 - writes.
    closed: list[str] = []
    uncovered: list[str] = []
    for member in members:
        state = states[member]
        covered = covered_by_member[member]

        if state in ("routed", "running"):
            if member in declared_uncovered:
                # The worker said this reply does not answer it: untouched, live,
                # for its own turn (close-resume owns re-driving a settled
                # record's still-open voice tasks).
                uncovered.append(member)
                continue
            try:
                transition_task(conn, member, "done", "task.completed",
                                {"answered_in": caller_id, "turn_group": group},
                                sets=member_sets)
            except SystemExit:
                print(f"task_complete.py: turn member {member} changed state; skipped",
                      file=sys.stderr)
                continue
            closed.append(member)

        elif state == "failed":
            # Failed member: check same-group marker AND coverage
            member_marker = newest_turn_marker(conn, member)
            if member_marker is None or member_marker.get("turn_group") != group:
                print(f"task_complete.py: turn member {member} is failed outside"
                      f" turn group {group}; skipped", file=sys.stderr)
                continue
            if covered:
                # Same group + coverage -> close done with copied answer
                try:
                    transition_task(conn, member, "done", "task.completed",
                                    {"answered_in": caller_id, "turn_group": group},
                                    sets=member_sets,
                                    allow_failed_turn_member=True)
                except SystemExit:
                    print(f"task_complete.py: turn member {member} changed state; skipped",
                          file=sys.stderr)
                    continue
                closed.append(member)
            else:
                # Same group but NO coverage -> stays failed, stderr notes it
                print(f"task_complete.py: turn member {member} has no coverage note; left failed",
                      file=sys.stderr)
                uncovered.append(member)

        else:
            print(f"task_complete.py: turn member {member} is {state}; skipped",
                  file=sys.stderr)
            continue

    return closed, uncovered


def run_repair(args: argparse.Namespace) -> None:
    """Operator repair (2026-11-09): `--task <done anchor> --repair-covers <id>...
    --reason <why>`. Re-closes members the OLD batched close falsely failed as
    uncovered. Sanctioned path only: the coverage marker + the existing
    `allow_failed_turn_member` edge of `transition_task` - never raw SQL.
    Every named member must (1) be `failed` with a newest `task.failed` event
    carrying `uncovered: true` (a real dispatch failure is NEVER repaired),
    (2) be in the anchor's newest turn marker's `turn_tasks`, and (3) carry that
    SAME `turn_group` as its own newest marker. The anchor must be `done`. Any
    refusal writes nothing for any member."""
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            anchor = conn.execute(
                "SELECT state, result_summary, result_short, result_structured,"
                " suggested_items FROM tasks WHERE task_id = ?", (args.task,)).fetchone()
            if anchor is None:
                fail(f"task not found: {args.task}")
            if anchor["state"] != "done":
                fail(f"--repair-covers needs the anchor {args.task} to be done "
                     f"(it is {anchor['state']!r}) - its answer is what gets copied")
            marker = newest_turn_marker(conn, args.task)
            group = marker.get("turn_group") if marker else None
            turn_tasks = marker.get("turn_tasks") if marker else None
            if not isinstance(turn_tasks, list) or group is None:
                fail(f"anchor {args.task} has no batched-turn marker - nothing to repair")
            member_sets = [
                ("result_summary = ?", anchor["result_summary"]),
                ("result_short = ?", anchor["result_short"]),
                ("result_structured = ?", anchor["result_structured"]),
                ("suggested_items = ?", anchor["suggested_items"]),
            ]
            members = list(dict.fromkeys(args.repair_covers))
            # Validate EVERY member first; only then write.
            for member in members:
                row = conn.execute("SELECT state FROM tasks WHERE task_id = ?",
                                   (member,)).fetchone()
                if row is None:
                    fail(f"task not found: {member}")
                if member == args.task or member not in turn_tasks:
                    fail(f"{member} is not in anchor {args.task}'s turn group {group}")
                if row["state"] != "failed":
                    fail(f"{member} is {row['state']!r}, not failed - nothing to repair")
                own = newest_turn_marker(conn, member)
                if own is None or own.get("turn_group") != group:
                    fail(f"{member}'s newest turn marker is not in the anchor's "
                         f"turn group {group} - refusing to copy this reply onto it")
                failed_ev = conn.execute(
                    "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.failed'"
                    " ORDER BY event_id DESC LIMIT 1", (member,)).fetchone()
                try:
                    failed_payload = json.loads(failed_ev[0]) if failed_ev else {}
                except (TypeError, ValueError):
                    failed_payload = {}
                if not (isinstance(failed_payload, dict)
                        and failed_payload.get("uncovered") is True
                        and failed_payload.get("turn_group") == group):
                    fail(f"{member} did not fail as 'uncovered' in group {group} (a real "
                         "dispatch failure is never repaired here)")
            for member in members:
                record_coverage_declaration(
                    conn, member, args.task,
                    step=f"Coverage declared after the fact: {args.reason.strip()}")
                transition_task(conn, member, "done", "task.completed",
                                {"answered_in": args.task, "turn_group": group},
                                sets=member_sets, allow_failed_turn_member=True)
            # Keep the anchor's own completion bookkeeping truthful.
            ev = conn.execute(
                "SELECT ref_id, payload_json FROM events WHERE task_id = ? AND"
                " kind = 'task.completed' ORDER BY event_id DESC LIMIT 1",
                (args.task,)).fetchone()
            if ev is not None:
                try:
                    payload = json.loads(ev["payload_json"])
                except (TypeError, ValueError):
                    payload = None
                if isinstance(payload, dict):
                    payload["turn_tasks"] = list(payload.get("turn_tasks") or []) + [
                        m for m in members if m not in (payload.get("turn_tasks") or [])]
                    payload["turn_uncovered"] = [
                        m for m in (payload.get("turn_uncovered") or []) if m not in members]
                    if not payload["turn_uncovered"]:
                        payload.pop("turn_uncovered")
                    conn.execute("UPDATE events SET payload_json = ? WHERE ref_id = ? AND task_id = ?",
                                 (json.dumps(payload, ensure_ascii=False), ev["ref_id"], args.task))
    finally:
        conn.close()
    emit({"task_id": args.task, "repaired": members, "answered_in": args.task})


def run_strip_envelope_repair(args: argparse.Namespace) -> None:
    """One-shot operator repair (2026-11-12, incident vi-f0ed8aa4344c):
    `--task <id> --strip-envelope-repair`. Strips the worker-invented
    '@---'/'---@' envelope marker lines from a DONE row's result_summary /
    result_short through the shared strip — the same open_ledger/transaction
    write path every completion uses, never raw SQL — records the
    task.summary_envelope_stripped audit event naming the removed lines and
    the caller dispatch, and changes NOTHING else on the row: state stays
    `done`, no re-delivery, no new card, no ping. Refusals are the flag's
    can-fail path: a row that is not done, or a done row WITHOUT the marker,
    is refused untouched."""
    conn = open_ledger()
    removed_count = 0
    try:
        with conn:
            begin_immediate(conn)
            row = conn.execute(
                "SELECT tenant_id, state, result_summary, result_short FROM tasks"
                " WHERE task_id = ?", (args.task,)).fetchone()
            if row is None:
                fail(f"task not found: {args.task}")
            if row["state"] != "done":
                fail(f"--strip-envelope-repair requires task {args.task} to be done "
                     f"(it is {row['state']!r}) — the flag repairs finished answers only")
            cleaned_summary, summary_removed = strip_answer_envelope(
                row["result_summary"] or "")
            cleaned_short, short_removed = (
                strip_answer_envelope(row["result_short"])
                if row["result_short"] else (row["result_short"], []))
            if not summary_removed and not short_removed:
                fail(f"--strip-envelope-repair: task {args.task} carries no envelope "
                     "marker lines ('@---'/'---@') in result_summary/result_short — "
                     "refusing to touch it (the flag repairs only rows still "
                     "carrying the envelope)")
            if summary_removed and not cleaned_summary.strip():
                fail(f"--strip-envelope-repair: task {args.task}'s result_summary is "
                     "ONLY envelope markers; stripping would empty the stored "
                     "answer — refusing (replace the row's answer instead)")
            removed_count = len(summary_removed) + len(short_removed)
            ts = now_iso()
            conn.execute(
                "UPDATE tasks SET result_summary = ?, result_short = ?,"
                " updated_at = ?"
                " WHERE task_id = ? AND tenant_id = ? AND state = 'done'",
                (cleaned_summary if summary_removed else row["result_summary"],
                 cleaned_short if short_removed else row["result_short"],
                 ts, args.task, row["tenant_id"]))
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                " payload_json, ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (row["tenant_id"], args.task, make_ref_id(), "task.completed", None,
                 json.dumps({
                     "envelope_stripped": True,
                     "kind": "task.summary_envelope_stripped",
                     "removed_lines": summary_removed + short_removed,
                     "removed_from_summary": summary_removed,
                     "removed_from_short": short_removed,
                     "repair": True,
                     "caller_dispatch": (
                         os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip() or None,
                 }, ensure_ascii=False), ts))
    finally:
        conn.close()
    emit({"task": args.task, "removed": removed_count})


def run_repair_title(args: argparse.Namespace) -> None:
    """One-shot operator repair (D3, 2026-11-16, incident vi-51d188bc3d73):
    `--repair-title --conversation-id <vi-…> --title <noun phrase>`. Repairs a
    conversation's stored title through `set_conversation_meta` with
    `force=True` — the sanctioned writer path, never raw SQL. `force` bypasses
    BOTH sticky gates (required: the watchdog title being repaired is <6 h
    old) and the flip guard; it still stamps `title_updated_at`, which IS the
    audit. No transition, no event row, no attention page."""
    ref_id = make_ref_id()
    conn = open_ledger()
    try:
        tenant_id = resolve_tenant(conn)
        exists = conn.execute(
            "SELECT 1 FROM tasks WHERE conversation_id = ? AND tenant_id = ? LIMIT 1",
            (args.conversation_id, tenant_id)).fetchone()
        if exists is None:
            fail(f"unknown conversation: {args.conversation_id}")
        with conn:
            begin_immediate(conn)
            set_conversation_meta(conn, args.conversation_id, tenant_id, now_iso(),
                                  title=args.title, force=True)
    finally:
        conn.close()
    print(f"[INFO] conversation title repaired: {args.conversation_id} "
          f"(ref {ref_id})", file=sys.stderr)
    emit({"conversation_id": args.conversation_id, "title": args.title,
          "ref_id": ref_id})


# ---------------------------------------------------------------------------
# Live background-run seam (turn lifecycle, 2026-10-29). A worker turn that
# launches a detached free-stack run (the registry row names the task through
# LANE_TASK_ID) is INTERNAL to the operator turn: the turn is not finished
# while that run works. Four live instances on 2026-10-28/29 closed `done` with
# a HOLDING NOTE as the result — "Parked on the monitor…", "Lane is building
# (attempt 1)… I will verify when it completes" — so the thread showed viewed
# with a non-answer while the work continued behind it.
#
# The seam below refuses a `done` close while the async-work registry carries a
# live lane row naming THIS task. The registry's ONE reader is
# pa/src/lib/observations.ts readLiveAsyncWork; this is its small Python twin,
# reading the same files the same way. The lane writer
# (pa/scripts/free-stack/lane.sh async_emit) appends one JSONL record per state
# transition to `~/.pa/observations/dispatch-lane-<lane>.jsonl` with provider
# "lane", identity path "@dispatch:lane-<lane>" and note
# `state[:<task id>][:<brief>]`. A lane's current state is its NEWEST line
# carrying a state token; a lane is live when its file is fresh (<6h) and the
# pid it recorded is alive (the TS ownerIsLive Rule 1).
#
# Deliberately NOT gated: a transition INTO `awaiting_input` (asking the
# operator mid-run is the designed path) and `cancelled` (the stop control) —
# both live in other scripts and are untouched by this one.
# ---------------------------------------------------------------------------
ASYNC_WINDOW_SECONDS = 7200           # AWARENESS_WINDOW_MS — the registry's window
ASYNC_DISPATCH_STALE_SECONDS = 21600  # DISPATCH_FILE_STALE_MS — a lane file this old is dead
ASYNC_LIVE_STATES = ("started", "running", "blocked")
ASYNC_NOTE_STATES = ("started", "running", "blocked", "done", "failed", "escalated")
ASYNC_NOTE_SUB_TOKENS = ("escalate", "halt")
_ASYNC_NOTE_RE = re.compile(
    r"^(started|running|blocked|done|failed|escalated)(?::(vi-[0-9a-f]+))?(?::([^:]+))?$")
_LANE_TASK_ID_RE = re.compile(r"^vi-[0-9a-f]+$")


def parse_async_note(note: object) -> tuple[str, str | None, str | None] | None:
    """(state, task id, brief) from one lane note, or None — twin of the TS
    parseAsyncNote. The strict grammar is `state[:<task id>][:<brief>]`, plus
    the two shapes the writer itself emits and the strict form cannot match:
    `state::<brief>` (a lane launched without LANE_TASK_ID) and
    `failed:halt` / `failed:escalate` (a lone §5.2 sub-token, not a brief)."""
    if not isinstance(note, str) or not note:
        return None
    strict = _ASYNC_NOTE_RE.match(note)
    if strict:
        note_task_id = strict.group(2)
        raw_brief = strict.group(3)
        brief = (None if note_task_id is None and raw_brief in ASYNC_NOTE_SUB_TOKENS
                 else raw_brief)
        return strict.group(1), note_task_id, brief
    parts = note.split(":")
    state = parts[0]
    if state not in ASYNC_NOTE_STATES:
        return None
    rest = parts[1:]
    if rest and rest[0] == "":
        rest.pop(0)
    note_task_id = None
    if rest and _LANE_TASK_ID_RE.match(rest[0]):
        note_task_id = rest.pop(0)
    if len(rest) == 1 and rest[0] in ASYNC_NOTE_SUB_TOKENS:
        return state, note_task_id, None
    return state, note_task_id, (rest[-1] if rest else None)


def pid_alive(pid: object) -> bool:
    """True when `pid` names a running process — twin of the TS isProcessAlive
    (`process.kill(pid, 0)`, EPERM counting as alive). Windows has no signal 0
    (os.kill there TERMINATES the process), so the Win32 handle query stands in;
    a pid we may not open reads as alive, exactly as EPERM does."""
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        if os.name == "nt":
            import ctypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_INVALID_PARAMETER = 87
            kernel32 = ctypes.windll.kernel32
            kernel32.OpenProcess.restype = ctypes.c_void_p
            kernel32.OpenProcess.argtypes = (ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong)
            kernel32.GetExitCodeProcess.argtypes = (ctypes.c_void_p,
                                                    ctypes.POINTER(ctypes.c_ulong))
            kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                # No such pid is the only "definitely dead" answer; any other
                # failure (access denied, protected process) means it exists.
                return kernel32.GetLastError() != ERROR_INVALID_PARAMETER
            try:
                code = ctypes.c_ulong()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return True
                return code.value == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def read_lane_records(path: str, now: float) -> list[dict]:
    """Tolerant read of one lane observation file: the records inside the
    registry window that carry a lane identity. Malformed lines are skipped —
    a truncated tail must never hide a lane that has a good earlier line."""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            raw = fh.read()
    except OSError:
        return []
    records: list[dict] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict) or rec.get("provider") != "lane":
            continue
        paths = rec.get("paths")
        if not isinstance(paths, list) or not paths or not isinstance(paths[0], str):
            continue
        if not paths[0].startswith("@dispatch:lane-"):
            continue
        try:
            ts = datetime.fromisoformat(str(rec.get("ts") or "").replace("Z", "+00:00"))
        except ValueError:
            continue
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        stamp = ts.timestamp()
        if stamp < now - ASYNC_WINDOW_SECONDS or stamp > now + 60:
            continue
        records.append({"ts": stamp, "raw_ts": rec.get("ts"), "note": rec.get("note"),
                        "pid": rec.get("pid")})
    return records


def live_async_run_for(task_id: str, home: str | None = None,
                       now: float | None = None) -> dict | None:
    """The lane run that names `task_id` and is still live, or None.

    One row per lane file: the newest line carrying a state token decides the
    lane's state (readLiveAsyncWork's rule), and only started/running/blocked
    are live — done/failed/escalated mean the run has stopped. A lane whose
    recorded pid is dead, or whose file has not been touched for 6h, is not
    live and never blocks a close. Liveness-wise this is the TS Rule 1 test;
    the repo-slug filter readObserved applies is deliberately skipped here —
    a `vi-…` id is unique, and a registry row naming THIS task is the
    evidence the seam needs regardless of which checkout wrote it.
    """
    if not task_id:
        return None
    now = time.time() if now is None else now
    obs_dir = os.path.join(home or pa_home(), "observations")
    try:
        names = sorted(os.listdir(obs_dir))
    except OSError:
        return None
    for name in names:
        if not (name.startswith("dispatch-lane-") and name.endswith(".jsonl")):
            continue
        path = os.path.join(obs_dir, name)
        try:
            if now - os.path.getmtime(path) > ASYNC_DISPATCH_STALE_SECONDS:
                continue
        except OSError:
            continue
        records = read_lane_records(path, now)
        if not records:
            continue
        current = None
        parsed = None
        for rec in reversed(records):
            candidate = parse_async_note(rec["note"])
            if candidate is not None:
                current, parsed = rec, candidate
                break
        if current is None or parsed is None:
            continue
        state, note_task_id, brief = parsed
        if note_task_id != task_id or state not in ASYNC_LIVE_STATES:
            continue
        pid = current["pid"]
        if isinstance(pid, int) and not pid_alive(pid):
            continue
        return {"lane": name[len("dispatch-lane-"):-len(".jsonl")],
                "state": state, "brief": brief,
                "last": current["raw_ts"], "pid": pid}
    return None


# ---------------------------------------------------------------------------
# Turn parts (2026-11-30, slice C; plans/2026-11-30-turn-parts-briefs/SPEC-C.md):
# `--task <turn> --part <key> [--title] [--for <task>]` publishes one finished
# item of a running turn WITHOUT closing it — a task.result_ready event
# carrying part {key, rev, text, title?, for_task?}. The server projects it
# into the turn's answer_parts (src/turn-parts.ts); the event mapper strips the
# text from every event payload. The close stays the complete answer.
# TURN_PART_KEY_RE twins src/contracts.ts (pinned by
# src/tests/turn-parts-worker.test.ts).
# ---------------------------------------------------------------------------
TURN_PART_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")
PART_TEXT_MAX = 20000
PART_TITLE_MAX = 200
PART_KEYS_MAX = 12
PART_EVENTS_MAX = 40
PART_ALLOWED_DESTS = frozenset({"help", "task", "title", "part", "part_for", "long", "long_file"})


def existing_parts(conn, task_id: str) -> list[dict]:
    """Every well-formed part event on the task, oldest first."""
    out: list[dict] = []
    for ev in conn.execute(
            "SELECT event_id, payload_json FROM events WHERE task_id = ?"
            " AND kind = 'task.result_ready' ORDER BY event_id ASC", (task_id,)).fetchall():
        try:
            payload = json.loads(ev["payload_json"] or "")
        except (TypeError, ValueError):
            continue
        part = payload.get("part") if isinstance(payload, dict) else None
        if not isinstance(part, dict) or not isinstance(part.get("key"), str):
            continue
        rev = part.get("rev")
        out.append({
            "event_id": int(ev["event_id"]), "key": part["key"],
            "rev": rev if isinstance(rev, int) and not isinstance(rev, bool) and rev >= 1 else 1,
            "text": part.get("text"), "title": part.get("title") or None,
            "for_task": part.get("for_task") or None,
        })
    return out


def run_part(args: argparse.Namespace, parser: argparse.ArgumentParser) -> None:
    """--part mode: legality, text guards, then one event (or none when unchanged)."""
    if args.part is None:
        parser.error("--for requires --part")
    for action in parser._actions:
        if action.dest in PART_ALLOWED_DESTS:
            continue
        if getattr(args, action.dest, action.default) != action.default:
            flag = action.option_strings[0] if action.option_strings else action.dest
            parser.error("--part takes only --task, --title, --for and --long or --long-file; "
                         f"drop {flag}")
    if not args.task:
        parser.error("--part requires --task")
    if TURN_PART_KEY_RE.fullmatch(args.part) is None:
        parser.error("--part must be a short lowercase key (letters, digits, - or _, up to 40 "
                     "characters, starting with a letter or digit)")
    if args.part_for is not None:
        if ORIGIN_TASK_ID_RE.fullmatch(args.part_for) is None:
            parser.error("--for must be a vi-<12 hex> task id")
        if args.part_for == args.task:
            parser.error("--for must name another message of this turn, not the --task itself")
    title = None
    if args.title is not None:
        title = args.title.strip()
        if not title:
            parser.error("--title must not be empty")
        if len(title) > PART_TITLE_MAX:
            parser.error(f"--title must be at most {PART_TITLE_MAX} characters for a part")
    if (args.long is None) == (args.long_file is None):
        parser.error('--part needs the part text: --long "<text>" or --long-file <path> (exactly one)')
    raw = args.long
    if args.long_file is not None:
        try:
            with open(args.long_file, "r", encoding="utf-8") as fh:
                raw = fh.read()
        except OSError as exc:
            parser.error(f"--long-file: cannot read {args.long_file}: {exc}")
    text, _removed = strip_answer_envelope((raw or "").replace("\r\n", "\n"))
    text = text.strip()
    if not text:
        parser.error("the part text must not be empty")
    if len(text) > PART_TEXT_MAX:
        parser.error(f"the part text is over {PART_TEXT_MAX} characters; split it into parts "
                     "or put it in the final answer")
    for refusal in (placeholder_refusal(text, "--summary"), receipt_summary_refusal(text),
                    flat_prose_refusal(text), wall_of_paragraphs_refusal(text)):
        if refusal:
            parser.error(refusal.replace("--summary", "the part text", 1))
    if check_secret_leak(args):
        refuse_secret_leak()

    caller = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip()
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (args.task,)).fetchone()
            if row is None:
                fail(f"task not found: {args.task}")
            task = dict(row)
            if task["state"] in TERMINAL_TASK_STATES:
                fail(f"task {args.task} is {task['state']}; no further parts are accepted")
            row_dispatch = (task.get("worker_dispatch_id") or "").strip()
            if row_dispatch and caller != row_dispatch:
                fail(f"task {args.task} is held by another run (dispatch {row_dispatch}); a part "
                     "is accepted only from the run that holds the task")
            if args.part_for is not None:
                fr = conn.execute("SELECT tenant_id, conversation_id FROM tasks WHERE task_id = ?",
                                  (args.part_for,)).fetchone()
                if (fr is None or fr[0] != task["tenant_id"]
                        or fr[1] != task["conversation_id"]):
                    fail(f"--for {args.part_for} must name another task in the same conversation")
            parts = existing_parts(conn, args.task)
            mine = [p for p in parts if p["key"] == args.part]
            latest = max(mine, key=lambda p: (p["rev"], p["event_id"])) if mine else None
            if (latest is not None and latest["text"] == text and latest["title"] == title
                    and latest["for_task"] == args.part_for):
                emit({"task_id": args.task, "part": args.part, "rev": latest["rev"],
                      "ref_id": None, "unchanged": True})
                return
            if latest is None and len({p["key"] for p in parts}) >= PART_KEYS_MAX:
                fail(f"task {args.task} already has {PART_KEYS_MAX} parts; republish an existing "
                     "key or put the rest in the final answer")
            if len(parts) >= PART_EVENTS_MAX:
                fail(f"task {args.task} reached {PART_EVENTS_MAX} part revisions; put the rest "
                     "in the final answer")
            rev = latest["rev"] + 1 if latest is not None else 1
            part: dict = {"key": args.part, "rev": rev, "text": text}
            if title:
                part["title"] = title
            if args.part_for is not None:
                part["for_task"] = args.part_for
            ref_id = make_ref_id()
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                " VALUES (?, ?, ?, 'task.result_ready', NULL, ?, ?)",
                (task["tenant_id"], args.task, ref_id,
                 json.dumps({"part": part}, ensure_ascii=False), now_iso()))
    finally:
        conn.close()
    emit({"task_id": args.task, "part": args.part, "rev": rev, "ref_id": ref_id, "unchanged": False})


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Complete a voice-inbox task with a plain-language result summary")
    parser.add_argument("--task", help="task id (vi-...)")
    parser.add_argument("--summary",
                        help="plain-language result for the operator's timeline")
    parser.add_argument("--short",
                        help="the answer in one or two plain sentences for an average "
                             "non-technical reader — the card's IN SHORT lead; the verdict, "
                             "not the reasoning, never a truncated start of the long answer")
    parser.add_argument("--covered-by",
                        help="task id of the covering task, required when the summary "
                             "claims this request is a duplicate / already routed or "
                             "covered elsewhere; verified against the ledger (must "
                             "exist in this tenant, have progressed, and carry the "
                             "same request) before the completion is accepted")
    parser.add_argument("--title", help="short noun phrase naming what this conversation is "
                                        "about (<=60 chars); overwrites any stored title")
    parser.add_argument("--recap", help="one or two plain sentences saying what is happening "
                                        "and where it stands (<=400 chars)")
    parser.add_argument("--next", help="one line naming what the operator has to do next — "
                                       "something only the operator can do, never assistant work "
                                       "like committing, pushing, deploying, restarting or running "
                                       "a skill; for a reply that ends in a NEXT ACTIONS block, this "
                                       "is its first You step; omitted or empty clears any stored "
                                       "action item, but is an error when --summary contains a "
                                       "literal NEXT ACTIONS line")
    parser.add_argument("--revise-summary", action="store_true", default=False,
                        help="force-rewrite the stored title/recap even though the "
                             "sticky gate would keep them (rare: genuine subject "
                             "change or correcting a wrong line)")
    parser.add_argument("--attach", action="append", default=[], metavar="PATH",
                        help="path to a result artifact on disk (a generated image, "
                             "PDF, export — repeatable); each is copied into "
                             "files/<task_id>/ under the attachments backend's "
                             "rules (result- prefix, -N de-conflict, tmp- staging) "
                             "so it renders on the finished task's card")
    parser.add_argument("--suggest", action="append", default=None, metavar="LABEL",
                        help="a short plain-language follow-up the user could tap "
                             "instead of typing (repeatable, 0..4, <=40 chars each, "
                             "no code/symbols); the script drops any entry that is "
                             "not plain language — chips never block the answer")
    parser.add_argument("--structured", metavar="PATH",
                        help="path to a JSON file with structured answer data "
                             "(comparison, listing, guide, form-set, or summary); "
                             "validated and stored in result_structured. "
                             "Shape: {\"type\": \"comparison\"|\"listing\"|\"guide\"|\"form-set\"|\"summary\", "
                             "\"title\": \"...\", \"recommendation\": \"...\", "
                             "\"items\": [{\"name\": \"...\", \"attributes\": {\"<label>\": \"<value>\"}, "
                             "\"actions\": [{\"label\": \"...\", "
                             "\"kind\": \"call\"|\"link\"|\"task\"|\"save\"|\"share\"}]}]}. "
                             "Per-kind action fields: \"call\" needs \"value\" (the phone "
                             "number), \"link\" needs \"url\" (http(s) only), \"task\" takes "
                             "optional \"prompt\" (the new task's request text; the label is "
                             "the fallback) — \"save\" and \"share\" need nothing beyond "
                             "label+kind. An action missing its target field renders no "
                             "control in the app. "
                             "Per-type item fields: \"listing\" items take \"summary\" or "
                             "\"description\" (one line); \"guide\" items add \"done\": bool and "
                             "\"points\" bullets; \"summary\" items take \"points\" or "
                             "\"attributes\" per section. "
                             "The form-set type carries \"steps\" instead of \"items\": each "
                             "step is {\"id\": \"<a-z0-9->\", \"prompt\" (or \"title\"): \"<the question>\", "
                             "\"type\": \"choice\"(default)|\"text\"|\"confirm\"|\"file\"}, options as "
                             "[{\"label\", \"note\"}] or bare strings, optional \"locked\"+\"answer\", "
                             "\"preselected\", and \"branch\" mapping an option label to a declared "
                             "step id. {\"submit\": \"create-task\"(default)|\"update-conversation\"|"
                             "\"save-only\", \"submit_early\": bool}. "
                             "The --summary stays the full answer; structured data is additional.")
    parser.add_argument("--create", action="store_true",
                        help="mint a NEW completed/failed conversation for a skill "
                             "deliverable (schema v17 source='skill' row) — never "
                             "takes --task; the task id is minted here")
    parser.add_argument("--skill",
                        help="the producing skill's name (required with --create; "
                             "^[a-z0-9][a-z0-9-]{0,63}$)")
    parser.add_argument("--long",
                        help="inline answer body for --create (the card's full "
                             "result text); mutually exclusive with --long-file")
    parser.add_argument("--long-file", metavar="PATH",
                        help="read the --create answer body from a file (utf-8, "
                             "must exist and be non-empty)")
    parser.add_argument("--home-topic", metavar="KEY",
                        help="'<chatId>_<threadId>' the skill deliverable homes to "
                             "(stored on routed_to; replies steer back there)")
    parser.add_argument("--origin-task", metavar="TASK_ID", default=None,
                        help="with --create: attach the deliverable to this "
                             "task's conversation")
    parser.add_argument("--machine-turn", action="store_true",
                        help="with --create: stamp origin: 'system' on the "
                             "task.received payload so the PWA hides this "
                             "machine-minted card (it carries no operator "
                             "question)")
    parser.add_argument("--trigger-summary", default=None,
                        help="with --create --machine-turn: a plain human sentence "
                             "saying what this machine turn IS and why — shown in the "
                             "request area where a visible card would show its title "
                             "(WP-L, 2026-11-06; refused without --machine-turn)")
    parser.add_argument("--occurrence-key", metavar="KEY", default=None,
                        help="with --create: dedup key for the scheduled "
                             "occurrence this delivery answers (e.g. "
                             "'daily-digest:2026-09-28'); refuses a second "
                             "delivery for the same key regardless of "
                             "title/body")
    parser.add_argument("--quiet", action="store_true",
                        help="with --create: deliver silently — skip the "
                             "fire_attention_ping page entirely (refused with "
                             "--failed: failures always page)")
    parser.add_argument("--failed", action="store_true",
                        help="with --create: record a failed deliverable "
                             "(state='failed' + task.failed event) instead of a "
                             "done one — always pages")
    parser.add_argument("--reason",
                        help="the failure reason (required non-empty with "
                             "--failed, <=300 chars)")
    parser.add_argument("--force", action="store_true",
                        help="with --create: bypass the 24h duplicate guard")
    parser.add_argument("--replace-routing-receipt", action="store_true",
                        help="--task only: override the done -> done refusal "
                             "when the task's routing receipt was mistakenly "
                             "closed as an answer by its OWN routing dispatch "
                             "(the routed-ask loopback incident shape) — "
                             "allowed only when the caller is a DIFFERENT "
                             "dispatch than the one that closed it; replaces "
                             "result_summary/result_short/result_structured "
                             "and writes an audit event naming the old text "
                             "and the caller")
    parser.add_argument("--strip-envelope-repair", action="store_true",
                        help="--task only, one-shot operator repair (2026-11-12 "
                             "envelope incident): strip the worker-invented "
                             "'@---'/'---@' envelope marker lines from a DONE "
                             "row's result_summary/result_short through the "
                             "shared strip + audit event, changing nothing "
                             "else on the row (state stays done, no ping); "
                             "refuses a row without the marker — never touched")
    parser.add_argument("--conversation-id", default=None, metavar="CONV_ID",
                        help="with --repair-title: the conversation whose title "
                             "is repaired (a vi-<12 hex> conversation root id)")
    parser.add_argument("--repair-title", action="store_true",
                        help="one-shot operator repair (D3, 2026-11-16, incident "
                             "vi-51d188bc3d73): repair a conversation's stored "
                             "title through set_conversation_meta with force=True "
                             "(bypasses BOTH sticky gates and the flip guard — "
                             "required when the stored title is <6 h old); takes "
                             "only --conversation-id + --title; no event row, no "
                             "attention page — the title_updated_at stamp IS the "
                             "audit; never raw SQL")
    parser.add_argument("--worker-cli", default=None,
                        help="with --create: the producing worker's CLI "
                             "(e.g. agy, zclaude) — stamps worker_cli; when "
                             "present ALL THREE worker_* values come from "
                             "these flags and the PA_WORKER_* env is ignored "
                             "(atomic — never a flag-cli + env-model mix)")
    parser.add_argument("--worker-model", default=None,
                        help="with --create: the model the producing worker "
                             "actually ran (only when provable — a declared "
                             "model or one the caller itself pinned); "
                             "requires --worker-cli")
    parser.add_argument("--worker-effort", default=None,
                        help="with --create: the effort tier the producing "
                             "worker ran at; requires --worker-cli")
    parser.add_argument("--keep-note", action="append", default=None, metavar="TEXT",
                        help="optional: a short note the conversation's notes should keep (for example the path or link of a brief you wrote); line breaks are kept; repeatable up to 3, each up to 500 characters; ignored with --create, --glance and --replace-routing-receipt")
    parser.add_argument("--glance", action="store_true", default=False,
                        help="Glance pre-check completion (2026-10-31): stamps "
                             "glance:true on the outcome event's payload — a "
                             "payload flag, never a new event kind. Lets the "
                             "briefing twins exclude this turn from future "
                             "conversation briefings unless directly continued. "
                             "A --glance close comes from the follow-up engine's "
                             "reader, with no worker present to reformat it, so "
                             "the format-only summary gates (link-claim, flat "
                             "prose, paragraph wall) are skipped; substance "
                             "guards still apply (2026-12-01, vi-a22d5deef5eb)")
    parser.add_argument("--glance-for", default=None, metavar="TASK_ID",
                        help="with --glance: the task id of the turn this status answer describes (the conversation's newest running turn, else asking, else queued); stamped as glance_for on the task.completed payload")
    parser.add_argument("--part", default=None, metavar="KEY", help="turn parts: publish one finished item of this running turn without closing it (text on --long/--long-file; optional --title, --for); republishing the same KEY replaces that part")
    parser.add_argument("--for", dest="part_for", default=None, metavar="TASK_ID", help="with --part: the message of this turn (same conversation) the part answers")
    parser.add_argument("--covers", action="append", default=None, metavar="TASK_ID",
                        help="repeatable: this one reply answers the named message of "
                             "the batch, or a message still waiting behind your turn in "
                             "this conversation — it closes with this reply and is not "
                             "sent again. Records a worker-authored coverage marker on "
                             "it, then closes it done with this answer copied. Declare "
                             "every message the reply answers")
    parser.add_argument("--covers-all", action="store_true", default=False,
                        help="batched turn only: --covers for EVERY other message of "
                             "the batch (except those named with --uncovered)")
    parser.add_argument("--uncovered", action="append", default=None, metavar="TASK_ID",
                        help="batched turn only (repeatable): this reply does NOT answer "
                             "the named message - it is left open, untouched, for its "
                             "own answer (never failed)")
    parser.add_argument("--uncovered-all", action="store_true", default=False,
                        help="batched turn only: for a worker-LESS runtime close (a dead "
                             "run's turn) - closes only --task; every other open message "
                             "of the batch is left exactly as it is, never failed or "
                             "refused. Exclusive with --covers/--covers-all/--uncovered")
    parser.add_argument("--repair-covers", action="append", default=None, metavar="TASK_ID",
                        help="OPERATOR repair (repeatable): with --task <done anchor> and "
                             "--reason, re-close a member the old batched close falsely "
                             "failed as uncovered, copying the anchor's answer. Same "
                             "turn group + an `uncovered:true` failure required")
    args = parser.parse_args(join_keep_note_values(normalize_argv(argv)))

    # Member-tenant fence (C32/H24): a member worker may address only its own
    # tenant's tasks. --create is pinned to the member's own tenant inside
    # resolve_tenant; --repair-title names a conversation root task.
    _member_tenant_guard.guard_task(args.task)
    _member_tenant_guard.guard_task(args.conversation_id)
    # --repair-covers writes into each named member row after unscoped
    # lookups (C32 verify, 2026-11-23): every id must be the member's own.
    _member_tenant_guard.guard_tasks(args.repair_covers)
    # --covered-by's lookup is unscoped too: "not found" vs "another tenant"
    # would tell a member whether someone else's id exists.
    _member_tenant_guard.guard_task(args.covered_by)
    _member_tenant_guard.guard_task(args.part_for)
    if args.part is not None or args.part_for is not None:
        run_part(args, parser)
        return

    # --- --repair-title: one-shot conversation-title repair (D3, 2026-11-16).
    # A row-text/meta repair, not a completion, so every completion/create-mode
    # flag would be silently dropped; refuse rather than mis-record (mirrors
    # --strip-envelope-repair's combo refusal below).
    if args.repair_title:
        if args.create or args.task:
            parser.error("--repair-title takes only --conversation-id/--title "
                         "(neither --task nor --create)")
        if not args.conversation_id:
            parser.error("--repair-title requires --conversation-id")
        if ORIGIN_TASK_ID_RE.fullmatch(args.conversation_id) is None:
            parser.error("--conversation-id must be a vi-<12 hex> conversation id")
        if not (args.title and args.title.strip()):
            parser.error("--repair-title requires --title (non-blank)")
        for flag, value in (
                ("--summary", args.summary), ("--short", args.short),
                ("--recap", args.recap), ("--next", args.next),
                ("--suggest", args.suggest), ("--long", args.long),
                ("--long-file", args.long_file), ("--structured", args.structured),
                ("--attach", args.attach), ("--glance", args.glance),
                ("--quiet", args.quiet), ("--failed", args.failed),
                ("--skill", args.skill), ("--covered-by", args.covered_by),
                ("--origin-task", args.origin_task),
                ("--home-topic", args.home_topic),
                ("--machine-turn", args.machine_turn),
                ("--occurrence-key", args.occurrence_key),
                ("--force", args.force),
                ("--revise-summary", args.revise_summary),
                ("--trigger-summary", args.trigger_summary),
                ("--worker-cli", args.worker_cli),
                ("--worker-model", args.worker_model),
                ("--worker-effort", args.worker_effort)):
            if value:
                parser.error(f"--repair-title takes only --conversation-id/--title; "
                             f"drop {flag}")
        run_repair_title(args)
        return

    # --- --worker-* provenance flags (--create-only, atomic over env) -------
    if (args.worker_cli is not None or args.worker_model is not None
            or args.worker_effort is not None):
        if args.worker_cli is None:
            parser.error("--worker-model/--worker-effort require --worker-cli")
        if not args.create:
            parser.error("--worker-* flags require --create")
        for flag, value in (("--worker-cli", args.worker_cli),
                            ("--worker-model", args.worker_model),
                            ("--worker-effort", args.worker_effort)):
            if value is not None and (not value.strip() or len(value) > 128):
                parser.error(f"{flag} must be non-empty and at most 128 chars")

    # --- mode legality (each violation -> parser.error, exit 2) -------------
    if not args.create and not args.task:
        parser.error("--task is required unless --create")
    if args.create and args.task:
        parser.error("--create mints a new task id; it does not take --task")
    if args.glance_for is not None:
        if not args.glance:
            parser.error("--glance-for requires --glance")
        if args.create:
            parser.error("--glance-for is not valid with --create")
        if ORIGIN_TASK_ID_RE.fullmatch(args.glance_for) is None:
            parser.error("--glance-for must be a vi-<12 hex> task id")
    coverage_flags = bool(args.covers or args.covers_all or args.uncovered or args.uncovered_all)
    if args.repair_covers:
        if args.create or coverage_flags or args.summary or args.replace_routing_receipt                 or args.covered_by is not None:
            parser.error("--repair-covers takes only --task/--repair-covers/--reason")
        if not (args.reason and args.reason.strip()):
            parser.error("--repair-covers requires --reason (the coverage declaration)")
        if len(args.reason) > FAILED_REASON_MAX:
            parser.error(f"--reason must be at most {FAILED_REASON_MAX} chars")
        # The repair writes --reason as a visible progress step: same leak guard.
        if check_secret_leak(args):
            refuse_secret_leak()
        run_repair(args)
        return
    if args.strip_envelope_repair:
        # One-shot envelope repair (2026-11-12): takes ONLY --task — it is a
        # row-text repair, not a completion, so every completion-mode flag
        # would be silently dropped; refuse rather than mis-record (mirrors
        # --repair-covers's combo refusal above).
        if args.create:
            parser.error("--strip-envelope-repair is only valid with --task, "
                         "not --create")
        for flag, value in (
                ("--summary", args.summary), ("--short", args.short),
                ("--title", args.title), ("--recap", args.recap),
                ("--next", args.next), ("--reason", args.reason),
                ("--structured", args.structured), ("--suggest", args.suggest),
                ("--attach", args.attach), ("--long", args.long),
                ("--long-file", args.long_file), ("--home-topic", args.home_topic),
                ("--origin-task", args.origin_task),
                ("--occurrence-key", args.occurrence_key),
                ("--covered-by", args.covered_by),
                ("--repair-covers", args.repair_covers),
                ("--glance-for", args.glance_for),
                ("--failed", args.failed), ("--quiet", args.quiet),
                ("--machine-turn", args.machine_turn), ("--force", args.force),
                ("--revise-summary", args.revise_summary),
                ("--glance", args.glance),
                ("--replace-routing-receipt", args.replace_routing_receipt),
                ("--covers/--covers-all/--uncovered/--uncovered-all", coverage_flags)):
            if value:
                parser.error(f"--strip-envelope-repair takes only --task; got {flag}")
        run_strip_envelope_repair(args)
        return
    if coverage_flags:
        if args.create or args.replace_routing_receipt or args.covered_by is not None:
            parser.error("--covers/--covers-all/--uncovered apply only to a plain --task "
                         "completion (not --create, --replace-routing-receipt or --covered-by)")
        if args.uncovered_all and (args.covers or args.covers_all or args.uncovered):
            parser.error("--uncovered-all is exclusive with --covers/--covers-all/--uncovered")
        both = sorted(set(args.covers or []) & set(args.uncovered or []))
        if both:
            parser.error(f"{', '.join(both)} named in both --covers and --uncovered")
        for flag, ids in (("--covers", args.covers), ("--uncovered", args.uncovered)):
            for tid in ids or []:
                if ORIGIN_TASK_ID_RE.fullmatch(tid) is None:
                    parser.error(f"{flag} takes vi-<12 hex> task ids; got {tid!r}")
    if not args.create and not args.summary:
        parser.error("--summary is required")
    if not args.create:
        # The create-only flags have no completion-mode meaning; a silently
        # ignored --failed would write a DONE row where the caller meant
        # FAILED — refuse rather than mis-record.
        if args.failed:
            parser.error("--failed is only valid with --create")
        if args.quiet:
            parser.error("--quiet is only valid with --create")
        if args.long or args.long_file:
            parser.error("--long/--long-file are only valid with --create")
        if args.home_topic is not None:
            parser.error("--home-topic is only valid with --create")
        if args.origin_task is not None:
            parser.error("--origin-task is only valid with --create")
        if args.machine_turn:
            parser.error("--machine-turn is only valid with --create")
        if args.occurrence_key is not None:
            parser.error("--occurrence-key is only valid with --create")
        if args.force:
            parser.error("--force is only valid with --create")
        if args.reason is not None:
            parser.error("--reason is only valid with --create --failed")
        if args.replace_routing_receipt and (args.title or args.recap or args.next
                                              or args.suggest):
            # Replace mode writes ONLY result_summary/result_short/
            # result_structured plus the audit event — it deliberately skips
            # the pending-ask sweep and conversation_meta (the original
            # closure already settled those). --title/--recap/--next only
            # ever take effect through that conversation_meta write, and
            # --suggest only through the completion_sets UPDATE that replace
            # mode's own CAS UPDATE does not run — all four would be
            # silently dropped rather than applied, so refuse rather than
            # mis-record (mirrors --failed's combo refusal above).
            parser.error("--replace-routing-receipt takes only --task/--summary/--short/"
                         "--structured/--attach/--covered-by — --title/--recap/--next/"
                         "--suggest are silently ignored in replace mode (conversation_meta "
                         "and suggested_items are untouched) — drop them, or run without "
                         "--replace-routing-receipt")
    else:
        if args.replace_routing_receipt:
            parser.error("--replace-routing-receipt is only valid with --task, not --create")
        if args.revise_summary:
            parser.error("--revise-summary is only valid with --task, not --create")
    if args.create:
        if not args.skill:
            parser.error("--create requires --skill")
        if not args.title:
            parser.error("--create requires --title")
        if args.title is not None and not args.title.strip():
            parser.error("--title must not be empty")
        if args.summary is not None:
            parser.error("--create takes --long/--long-file, not --summary")
        if args.long and args.long_file:
            parser.error("--long and --long-file are mutually exclusive")
        if args.failed:
            if not (args.reason and args.reason.strip()):
                parser.error("--failed requires --reason")
            if (args.long or args.long_file or args.short or args.attach
                    or args.suggest or args.next or args.recap):
                parser.error("--failed takes only --skill/--title/--reason/--home-topic/--force"
                             "/--worker-cli/--worker-model/--worker-effort")
            if args.quiet:
                parser.error("--quiet cannot combine with --failed (failures always page)")
        else:
            if not (args.long or args.long_file):
                parser.error("--create requires --long or --long-file")
            if not (args.short and args.short.strip()):
                parser.error("--create requires --short (the card's IN SHORT lead)")
            if args.recap is not None and not args.recap.strip():
                parser.error("--recap must not be empty")
        if args.covered_by is not None:
            parser.error("--covered-by is not valid with --create — there is no "
                         "pre-existing task for a minted row to be covered by")
        if args.trigger_summary is not None and not args.machine_turn:
            parser.error("--trigger-summary requires --machine-turn (a visible card "
                         "already shows its title as the request text)")
        if args.structured is not None:
            parser.error("--structured is not supported with --create yet")
    # Pattern/length checks, the spec's tail of the legality list — they apply
    # to either mode (a stray --skill on a completion call still errors).
    if args.skill is not None and SKILL_NAME_RE.fullmatch(args.skill) is None:
        parser.error("--skill must match ^[a-z0-9][a-z0-9-]{0,63}$")
    if args.home_topic is not None and HOME_TOPIC_RE.fullmatch(args.home_topic) is None:
        parser.error("--home-topic must be a '<chatId>_<threadId>' key")
    if args.origin_task is not None and ORIGIN_TASK_ID_RE.fullmatch(args.origin_task) is None:
        parser.error("--origin-task must be a vi-<12 hex> task id")
    if args.reason is not None and len(args.reason) > FAILED_REASON_MAX:
        parser.error(f"--reason must be at most {FAILED_REASON_MAX} chars")
    if args.long is not None and not args.long.strip():
        parser.error("--long must not be empty")
    if args.create:
        run_create(args)
        return

    if not args.summary.strip():
        parser.error("--summary must not be empty")
    if args.short is not None and not args.short.strip():
        parser.error("--short must not be empty")
    if args.title is not None and not args.title.strip():
        parser.error("--title must not be empty")
    if args.recap is not None and not args.recap.strip():
        parser.error("--recap must not be empty")
    # Envelope strip (2026-11-12): normalize BEFORE every guard so the cleaned
    # text is both checked and stored — everything downstream (receipt /
    # flat-prose / wall / promise / repaste guards, storage, NEXT ACTIONS
    # check, card) sees the stripped text. Fail-open by construction:
    # strip_answer_envelope returns its input unchanged unless it removed
    # markers, and never raises.
    args.summary, envelope_summary_removed = strip_answer_envelope(args.summary)
    args.short, envelope_short_removed = (
        strip_answer_envelope(args.short) if args.short is not None
        else (args.short, []))
    envelope_removed = envelope_summary_removed + envelope_short_removed
    has_next_actions_line = any(line.strip() == "NEXT ACTIONS" for line in args.summary.splitlines())
    if has_next_actions_line and not (args.next and args.next.strip()):
        parser.error("--next must not be empty when --summary contains a NEXT ACTIONS line")
    for _flag, _val in (("--summary", args.summary), ("--short", args.short)):
        _ph = placeholder_refusal(_val, _flag)
        if _ph:
            parser.error(_ph)
    # --glance close shape (2026-12-01, incident vi-a22d5deef5eb): a --glance
    # close is the follow-up engine's READER answer — no worker is present to
    # reformat a refusal, so a refusal on worker-PRESENTATION shape only loses
    # the answer: the engine's blind fallback then stored a cut copy of it
    # (the operator's card showed a 198-char flattened text ending "expired
    # at…"). An answer to "why is sending a new link not working" says "the
    # card sent … its link was never opened" — outcome narration, not a claim
    # to have produced a link. These three format-only gates therefore stand
    # down on --glance; every substance guard stays on (secret leak,
    # placeholder, deferral promise, duplicate claim, transcript repaste,
    # choice echo, state checks, --glance-for validation, and the receipt
    # command-output-marker branch above).
    glance_close = bool(args.glance)
    receipt_refusal = receipt_summary_refusal(args.summary, glance=glance_close)
    if receipt_refusal:
        parser.error(receipt_refusal)
    if not glance_close:
        flat_refusal = flat_prose_refusal(args.summary)
        if flat_refusal:
            parser.error(flat_refusal)
        # Two-tier standard (2026-11-06): past WALL_PROSE_MAX_CHARS paragraph
        # breaks alone are not structure — the card still reads as a wall.
        # --task completion only; --create keeps its accept-shaped-bodies
        # contract (see the guard's comment above).
        wall_refusal = wall_of_paragraphs_refusal(args.summary)
        if wall_refusal:
            parser.error(wall_refusal)

    # Secret leak guard: check if any vault secret appears in answer texts
    if check_secret_leak(args):
        refuse_secret_leak()

    # AI-234: sanitize the --suggest chips (fail-OPEN — drop offenders, keep
    # survivors). Chips never block the answer: the --summary write below runs
    # regardless. all_suggest_dropped tracks whether --suggest was passed AND
    # every entry was non-plain, so the script can exit non-zero AFTER the
    # completion lands (a warning, not a blocking refusal).
    suggest_passed = args.suggest is not None
    suggested_items = sanitize_suggested_items(args.suggest)
    all_suggest_dropped = suggest_passed and len(suggested_items) == 0 and len(args.suggest) > 0

    # P1: structured answer data (--structured). Optional — when absent,
    # result_structured stays NULL and the PWA falls back to markdown.
    result_structured_json = None
    if args.structured is not None:
        try:
            with open(args.structured, "r", encoding="utf-8") as fh:
                raw = fh.read()
        except OSError as exc:
            fail(f"--structured: cannot read {args.structured}: {exc}")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            fail(f"--structured: invalid JSON in {args.structured}: {exc}")
        result_structured_json = validate_structured(parsed, args.structured)

    # Result artifacts copy BEFORE the ledger work (task_blocker_ask.py's
    # ordering): every path must exist up front — a missing one fails
    # side-effect-free — and a later refusal keeps the copies as evidence.
    attached = copy_attachments(
        args.task, args.attach or [],
        os.path.join(pa_home(), "voice-inbox", "files"))

    origin_topic = None
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            row = conn.execute(
                "SELECT * FROM tasks WHERE task_id = ?", (args.task,)
            ).fetchone()
            if row is None:
                fail(f"task not found: {args.task}")
            task = dict(row)
            if envelope_removed:
                # Envelope-strip audit (2026-11-12), following the
                # --replace-routing-receipt event pattern above. The ledger's
                # events.kind CHECK admits no 12th kind without a ledger.ts
                # migration (none in this change), so — exactly like the
                # receipt override — the semantic kind rides the payload on a
                # task.completed row: kind 'task.completed',
                # envelope_stripped: true, kind:
                # 'task.summary_envelope_stripped', the removed lines and the
                # caller dispatch.
                conn.execute(
                    "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                    " payload_json, ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (task["tenant_id"], args.task, make_ref_id(), "task.completed",
                     None,
                     json.dumps({
                         "envelope_stripped": True,
                         "kind": "task.summary_envelope_stripped",
                         "removed_lines": envelope_removed,
                         "removed_from_summary": envelope_summary_removed,
                         "removed_from_short": envelope_short_removed,
                         "caller_dispatch": (
                             os.environ.get("PA_WORKER_DISPATCH_ID")
                             or "").strip() or None,
                     }, ensure_ascii=False), now_iso()))
            if args.glance_for:
                gf_row = conn.execute(
                    "SELECT tenant_id, conversation_id FROM tasks WHERE task_id = ?",
                    (args.glance_for,)).fetchone()
                if (gf_row is None or gf_row[0] != task["tenant_id"]
                        or gf_row[1] != task["conversation_id"]
                        or args.glance_for == args.task):
                    fail(f"--glance-for {args.glance_for} must name another task in the same conversation")

            # --- Routed-ask loopback enforcement (2026-09-27) ---------------
            # Deterministic, no text heuristics: identity only. Caller
            # identity rides PA_WORKER_DISPATCH_ID; the routing dispatch's
            # identity was recorded on the task.routed event's payload by
            # route_task.py (transition_task clears tasks.worker_dispatch_id
            # on entry into `routed`, so the row itself carries no post-route
            # trace — only the event does). Either side absent -> fail OPEN;
            # a fabricated identity is worse than a missed check.
            caller_dispatch_id = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip() or None

            def _latest_event_payload(kind: str) -> dict | None:
                ev = conn.execute(
                    "SELECT payload_json FROM events WHERE task_id = ? AND kind = ?"
                    " ORDER BY event_id DESC LIMIT 1",
                    (args.task, kind),
                ).fetchone()
                if ev is None or not ev["payload_json"]:
                    return None
                try:
                    return json.loads(ev["payload_json"])
                except json.JSONDecodeError:
                    return None

            routed_payload = _latest_event_payload("task.routed")
            routed_by_dispatch = (routed_payload or {}).get("routed_by_dispatch")

            # A: the route stage never closes the task it routed — refuse a
            # same-dispatch close from `routed` (vi-df5b56f7470a incident
            # shape). The destination worker's own dispatch, or a caller with
            # no identity at all (the bot's late closure sweep runs
            # task_complete.py with no worker env), is untouched.
            if (task["state"] == "routed" and caller_dispatch_id is not None
                    and routed_by_dispatch is not None
                    and caller_dispatch_id == routed_by_dispatch):
                fail(f"task {args.task} was routed by this same dispatch; the route "
                     "stage must stop after routing — only the destination worker "
                     "closes this task (routed-ask loopback guard)")

            # B0: --replace-routing-receipt only ever makes sense against a
            # task that is already done (a routing-receipt closure to
            # replace) — refuse immediately on any other state (e.g. still
            # `routed`) with a clear, named-state message rather than falling
            # through to the generic done->done / illegal-transition path.
            if args.replace_routing_receipt and task["state"] != "done":
                fail(f"--replace-routing-receipt requires task {args.task} to be done "
                     f"(it is {task['state']!r})")

            # B: --replace-routing-receipt override safety net for a card
            # ALREADY stuck with a routing-receipt closure (state done,
            # closed by its OWN routing dispatch) — legal only for a
            # DIFFERENT dispatch than the one that produced that closure.
            replace_mode = False
            if task["state"] == "done":
                completed_prev = _latest_event_payload("task.completed")
                closed_by_dispatch = (completed_prev or {}).get("closed_by_dispatch")
                # Compute both eligibility shapes
                is_routing_receipt = (
                    routed_payload is not None
                    and routed_by_dispatch is not None
                    and closed_by_dispatch is not None
                    and closed_by_dispatch == routed_by_dispatch
                    and caller_dispatch_id is not None
                    and caller_dispatch_id != routed_by_dispatch
                )
                is_salvage = completed_prev is not None and closed_by_dispatch is None and not (completed_prev or {}).get("receipt_replaced")
                
                if args.replace_routing_receipt:
                    if not (is_routing_receipt or is_salvage):
                        fail(f"--replace-routing-receipt requires task {args.task} to have been closed by its own routing dispatch or by an automatic salvage closure (a completion with no dispatch identity); its completion was recorded by dispatch {closed_by_dispatch}")
                    if is_routing_receipt:
                        if routed_payload is None or routed_by_dispatch is None:
                            fail(f"--replace-routing-receipt requires task {args.task} to carry a routing receipt (a task.routed event recording the routing dispatch's identity); none is recorded")
                        if closed_by_dispatch is None or closed_by_dispatch != routed_by_dispatch:
                            fail(f"--replace-routing-receipt requires task {args.task} to have been closed by its OWN routing dispatch (a routing-receipt closure); it was not")
                        if caller_dispatch_id is None:
                            fail("--replace-routing-receipt requires the caller's own dispatch identity (PA_WORKER_DISPATCH_ID) to be present")
                        if caller_dispatch_id == routed_by_dispatch:
                            fail(f"task {args.task} is done; --replace-routing-receipt refuses because the caller is the SAME dispatch that produced the routing-receipt closure — only a different dispatch may replace it")
                        replace_mode = True
                    elif is_salvage:
                        # Same-dispatch refusal does NOT apply to salvage shape
                        if caller_dispatch_id is None:
                            fail("--replace-routing-receipt requires the caller's own dispatch identity (PA_WORKER_DISPATCH_ID) to be present")
                        replace_mode = True
                else:
                    answered_in = (completed_prev or {}).get("answered_in")
                    if answered_in:
                        # D8: a member the turn already answered is a no-op
                        # success — its answer lives on the caller, and the
                        # done -> done refusal would make a stale shell's
                        # retry look like an incident.
                        emit({"task_id": args.task, "state": "done",
                              "answered_in": answered_in, "written": False})
                        return
                    message = (f"illegal task state transition: done -> done "
                               f"(task {args.task} is done)")
                    if is_routing_receipt:
                        message += (" — this task was closed by its own routing "
                                    "dispatch; pass --replace-routing-receipt to "
                                    "replace that receipt with your answer")
                    if is_salvage:
                        message += (" — this task was closed by an automatic salvage closure with no dispatch identity; pass --replace-routing-receipt to replace it with your answer")
                    fail(message)

            # Live background-run seam (2026-10-29, turn lifecycle): the turn
            # is not finished while a detached run that names THIS task still
            # works — a done close here would park live work behind a
            # non-answer. Legal alternatives are named, not implied: post a
            # progress update, ask with the question action (awaiting_input),
            # or cancel the task (the stop control). A receipt REPLACEMENT is
            # not a turn close and is left alone.
            if not replace_mode:
                live_run = live_async_run_for(args.task)
                if live_run is not None:
                    detail = (f" (lane {live_run['lane']}: {live_run['state']}"
                              + (f" on {live_run['brief']}" if live_run["brief"] else "")
                              + ", last update " + str(live_run["last"]) + ")")
                    fail("a background run for this task is still live — post "
                         "progress instead, or cancel the task to stop the run"
                         + detail)
                # Deferral-promise guard (2026-11-02): a done close whose text
                # promises future work must have an OWNED follow-up — never a
                # silent end. Runs inside the transaction, so the refusal
                # leaves the task exactly where it was.
                promise_phrase = deferral_promise_hit(args.summary, args.short)
                if promise_phrase is not None and not active_followup_exists(args.task, task):
                    fail(promise_refusal(args.task, promise_phrase))
                # Choice-echo guard (2026-11-08): the close text is never the
                # operator's own choice label echoed back.
                echoed = choice_echo_hit(args.summary, args.short, choice_option_labels(conn, args.task))
                if echoed is not None:
                    fail(choice_echo_refusal(echoed))

            completed_payload: dict = {"result_chars": len(args.summary)}
            if args.glance:
                # Glance pre-check completion (brief 01-glance-core): the
                # briefing twins read this payload flag to skip the turn in
                # future briefings unless it is directly continued. A payload
                # flag on the existing kind — never a new event kind.
                completed_payload["glance"] = True
                if args.glance_for:
                    completed_payload["glance_for"] = args.glance_for
            if not args.glance and not args.create and not args.replace_routing_receipt:
                keep_notes = keep_note_values(args.keep_note)
                if keep_notes:
                    completed_payload["keep_notes"] = keep_notes
            if caller_dispatch_id:
                # Audit trail for the loopback guard above: the identity of
                # WHOEVER closed this task, so a later --replace-routing-receipt
                # call can prove the closure it targets came from the routing
                # dispatch itself.
                completed_payload["closed_by_dispatch"] = caller_dispatch_id
            salvage_source = (os.environ.get("PA_VOICE_SALVAGE_CLOSE") or "").strip()[:128]
            if salvage_source and not caller_dispatch_id:
                completed_payload["salvage_close"] = salvage_source
            if attached:
                # Optional key, omitted when none (the route-queue optional-key
                # convention); TS residual: contracts.ts TaskCompletedPayload
                # gains `attachments?: string[]` (AI-244).
                completed_payload["attachments"] = [name for name, _ in attached]
            if suggested_items:
                # AI-234: mirrors the tasks.suggested_items column for audit
                # parity with attachments (contracts.ts TaskCompletedPayload
                # gains `suggested_items?: string[]`).
                completed_payload["suggested_items"] = suggested_items
            if result_structured_json:
                # P1: a stored flag, not the JSON — the event only needs to
                # say structured data landed on the row (audit parity with
                # attachments/suggested_items; TaskCompletedPayload gains
                # `result_structured?: boolean`).
                completed_payload["result_structured"] = True
            # Completion-mode provenance (2026-09-22): a task that completes
            # without ever emitting task.progress still gets env provenance —
            # when PA_WORKER_CLI is non-empty the worker_* columns take the
            # env triple (empty env -> NULL for model/effort). D9/D12: the
            # completing hop never erases its own served model; a different
            # hop still wins. Serving-hop guard (2026-11-12, live repro
            # vi-739abf35d312): a STALE mid-chain hop that closes after a
            # later serving hop already stamped the row (a leaked orphan that
            # survived the failover-kill, or a slow loser of the chain) must
            # never overwrite the serving hop's identity with its own — the
            # row keeps the serving hop's cli/model/effort, while the answer
            # text and the closed_by_dispatch audit still record the caller.
            completion_sets = [
                ("result_summary = ?", args.summary),
                ("result_short = COALESCE(?, result_short)",
                 args.short if args.short and args.short.strip() else None),
                ("suggested_items = ?",
                 json.dumps(suggested_items, ensure_ascii=False) if suggested_items else None),
                ("result_structured = COALESCE(?, result_structured)", result_structured_json),
            ]
            env_cli = (os.environ.get("PA_WORKER_CLI") or "").strip()
            if env_cli:
                hop_dispatch = (os.environ.get("PA_WORKER_DISPATCH_ID") or "").strip()
                env_model = (os.environ.get("PA_WORKER_MODEL") or "").strip() or None
                row_cli = (task["worker_cli"] or "").strip()
                row_dispatch = (task["worker_dispatch_id"] or "").strip()
                # transition_task sets take one value per fragment (no SQL
                # CASE), so the keep-vs-env choice is computed here in python
                # from the stored pair read inside this same BEGIN IMMEDIATE.
                same_hop = bool(hop_dispatch) and row_dispatch == hop_dispatch

                def _newest_worker_event_id(cli_name: str) -> int | None:
                    # Newest task.progress event attributed to this cli (the
                    # `worker` payload rides every hop's start/switch/progress
                    # line); event_id is insertion order, so a bigger id is a
                    # later-acting hop. Unparseable payloads are skipped.
                    for ev in conn.execute(
                            "SELECT event_id, payload_json FROM events"
                            " WHERE task_id = ? AND kind = 'task.progress'"
                            " ORDER BY event_id DESC", (args.task,)).fetchall():
                        try:
                            payload = json.loads(ev["payload_json"] or "")
                        except json.JSONDecodeError:
                            continue
                        worker = payload.get("worker")
                        if isinstance(worker, dict) and worker.get("cli") == cli_name:
                            return int(ev["event_id"])
                    return None

                # A caller whose dispatch differs from the row's stamped
                # dispatch AND whose cli's last-acted event predates the row
                # cli's last-acted event is a STALE hop: the row has already
                # moved to a later serving hop. Identity absent either side
                # fails OPEN (env wins) — the guard never fabricates a
                # staleness it cannot prove.
                stale_caller = (
                    not same_hop
                    and bool(hop_dispatch)
                    and bool(row_cli)
                    and row_cli != env_cli
                )
                if stale_caller:
                    row_newest = _newest_worker_event_id(cli_name=row_cli)
                    caller_newest = _newest_worker_event_id(cli_name=env_cli)
                    # Fail open: if the caller's cli has no attributed event
                    # (its own hop stamp never landed), staleness cannot be
                    # proven — the caller may be the newest hop; env wins.
                    if row_newest is None or caller_newest is None or caller_newest > row_newest:
                        stale_caller = False

                if stale_caller:
                    completion_sets += [
                        ("worker_cli = ?", task["worker_cli"]),
                        ("worker_model = ?", task["worker_model"]),
                        ("worker_effort = ?", task["worker_effort"]),
                    ]
                else:
                    keep_served_model = same_hop and task["worker_model"] is not None
                    completion_sets += [
                        ("worker_cli = ?", env_cli),
                        ("worker_model = ?",
                         task["worker_model"] if keep_served_model else env_model),
                        ("worker_effort = ?",
                         (os.environ.get("PA_WORKER_EFFORT") or "").strip() or None),
                    ]
            parked_closed: list[str] = []
            if replace_mode:
                # State stays `done` — this is a receipt REPLACEMENT, not a
                # state transition, so transition_task's source-state gate
                # (which does not admit `done` as a source into `done`) does
                # not apply here; the WHERE clause's own `state = 'done'`
                # is the atomicity guard instead (a concurrent state change
                # loses the race honestly rather than silently).
                ts = now_iso()
                old_result_short = task["result_short"]
                cursor = conn.execute(
                    "UPDATE tasks SET result_summary = ?,"
                    " result_short = COALESCE(?, result_short),"
                    " result_structured = COALESCE(?, result_structured),"
                    " updated_at = ?"
                    " WHERE task_id = ? AND tenant_id = ? AND state = 'done'",
                    (args.summary,
                     args.short if args.short and args.short.strip() else None,
                     result_structured_json, ts, args.task, task["tenant_id"]))
                if cursor.rowcount != 1:
                    fail(f"task {args.task} changed state concurrently; re-read it "
                         "and retry --replace-routing-receipt")
                ref_id = make_ref_id()
                replaced_payload = {
                    "result_chars": len(args.summary),
                    "receipt_replaced": True,
                    "old_result_short": old_result_short,
                    "replaced_by_dispatch": caller_dispatch_id,
                    "routed_by_dispatch": routed_by_dispatch,
                }
                # Covered while parked (2026-12-01): the message was answered
                # inside another task's reply, and a receipt replacement says
                # nothing about who answered it — carry the keys over so the app
                # keeps the message folded into that reply and the
                # duplicate-close guard keeps its `written: false` no-op.
                if isinstance((completed_prev or {}).get("answered_in"), str) \
                        and (completed_prev or {}).get("covered_while_parked") is True:
                    replaced_payload["answered_in"] = completed_prev["answered_in"]
                    replaced_payload["covered_while_parked"] = True
                conn.execute(
                    "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                    " payload_json, ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (task["tenant_id"], args.task, ref_id, "task.completed", None,
                     json.dumps(replaced_payload, ensure_ascii=False), ts))
                cancelled_pending_inputs = 0
            else:
                # The completion: ONE UPDATE gated on the table's `done` sources
                # (routed, running) through the shared helper. An asking task is
                # refused with the way out named — closing it would drop the
                # operator's question (thread lifecycle, 2026-09-17).
                ref_id, ts = transition_task(
                    conn, args.task, "done", "task.completed", completed_payload,
                    sets=completion_sets,
                    allow_received_with_glance=bool(args.glance),
                    refuse=lambda state: (
                        f"task {args.task} is awaiting_input; it is waiting on the operator's "
                        "answer, and completing it would drop that question — withdraw the "
                        f"question first (task_input.py cancel --task {args.task}) or wait for "
                        "the answer, then run task_complete.py again"
                        if state == "awaiting_input" else
                        f"illegal task state transition: {state} -> done "
                        f"(task {args.task} is {state})"))
                # One completion closes the turn (D8): parked follow-ups listed
                # in --covers close first, then every other live member of the
                # newest turn group is closed in THIS transaction. The caller's
                # payload then names them. Skipped for --covered-by: that close
                # claims a duplicate, not an answer to the turn.
                if args.covered_by is None:
                    parked_closed, remaining_covers = close_parked_followups(
                        conn, args.task, args.covers or [])
                    closed_members, uncovered_members = close_turn_members(
                        conn, args.task, covers=remaining_covers or None,
                        covers_all=args.covers_all, uncovered_ids=args.uncovered,
                        uncovered_all=args.uncovered_all)
                    if closed_members or uncovered_members:
                        completed_payload["turn_tasks"] = closed_members
                    if uncovered_members:
                        completed_payload["turn_uncovered"] = uncovered_members
                    if parked_closed:
                        completed_payload["parked_covered"] = parked_closed
                    if closed_members or uncovered_members or parked_closed:
                        conn.execute(
                            "UPDATE events SET payload_json = ?"
                            " WHERE ref_id = ? AND task_id = ?",
                            (json.dumps(completed_payload, ensure_ascii=False),
                             ref_id, args.task))
            # Condition-resume follow-up guard (2026-11-24 incident): an
            # `Automatic follow-up [cr-<8hex>]:` turn cannot close done while
            # its condition-resume state is still active and unrearmed. Runs
            # inside the transaction; fail() exits with the transaction
            # UNCOMMITTED, rolling back args.task, parked_closed AND
            # closed_members. Skipped for receipt replacement, --glance, and
            # PA_VOICE_SALVAGE_CLOSE salvage closes.
            if not replace_mode and not args.glance and not salvage_source:
                if args.covered_by is None:
                    closing_ids = [args.task, *parked_closed, *closed_members]
                else:
                    closing_ids = [args.task]
                unresolved_cr = unresolved_cr_followup(conn, closing_ids)
                if unresolved_cr is not None:
                    print(cr_followup_refusal(unresolved_cr[0], unresolved_cr[1]),
                          file=sys.stderr)
                    fail(cr_followup_refusal(unresolved_cr[0], unresolved_cr[1]))
            # The duplicate-close gate: engage when the worker names a cover
            # OR when the summary's phrasing claims one. A refusal exits 1 and
            # rolls the completion above back — the task stays in its state.
            if args.covered_by is not None or DUPLICATE_CLAIM_RE.search(args.summary):
                if args.covered_by is None:
                    fail("duplicate-close guard: the summary claims this request is "
                         "already covered elsewhere; pass --covered-by <task-id> of "
                         "the task carrying the same request, or do the work and "
                         "complete with a plain outcome summary — an unverified "
                         "coverage close silently drops the operator's request "
                         "(incident 2026-09-12, vi-499aac51e800)")
                verify_covered_by(conn, task, args.covered_by)
            if transcript_repaste_hit(args.summary, task["request_text"]):
                fail("--summary re-pastes the request transcript verbatim (2+ "
                     "sentences) — the summary is the OUTCOME for the operator: "
                     "what was asked and what resulted, in plain language, never "
                     "the transcript or other process output; re-run with a real "
                     "plain-language summary")
            if not replace_mode:
                # Own asks only (2026-09-17): a finished task leaves no stray pending
                # ask of its OWN behind; another task's question is never touched —
                # the newest message's handler concludes the thread, and an older
                # task finishing must not erase a newer task's ask.
                cur = conn.execute(
                    "UPDATE input_requests SET status = 'cancelled', answered_at = ?"
                    " WHERE task_id = ? AND tenant_id = ? AND status = 'pending'",
                    (ts, args.task, task["tenant_id"]),
                )
                cancelled_pending_inputs = cur.rowcount
                received = conn.execute(
                    "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.received'"
                    " ORDER BY event_id ASC LIMIT 1", (args.task,)).fetchone()
                try:
                    origin_topic = (json.loads(received[0]).get("origin_topic")
                                    if received is not None else None)
                except (ValueError, AttributeError):
                    origin_topic = None
                # next_action (2026-09-17): completion writes --next, or clears it,
                # only when this task IS the conversation's newest task by send time;
                # an older task finishing keeps the action a newer ask set.
                # Exclude glance pings and messages answered inside another task's
                # reply (batched or parked-covered) so the answering reply stays newest.
                newest = conn.execute(
                    "SELECT task_id FROM tasks WHERE conversation_id = ? AND tenant_id = ?"
                    " AND NOT (state = 'done' AND EXISTS (SELECT 1 FROM events gl_ev"
                    " WHERE gl_ev.task_id = tasks.task_id AND gl_ev.tenant_id = tasks.tenant_id"
                    " AND gl_ev.kind = 'task.completed' AND gl_ev.payload_json LIKE '%\"glance\"%'"
                    " AND (CASE WHEN json_valid(gl_ev.payload_json)"
                    " THEN json_extract(gl_ev.payload_json, '$.glance') ELSE 0 END) = 1))"
                    " AND NOT (state = 'done' AND COALESCE((SELECT json_extract(ae.payload_json, '$.answered_in')"
                    " FROM events ae WHERE ae.task_id = tasks.task_id AND ae.tenant_id = tasks.tenant_id"
                    " AND ae.kind = 'task.completed' AND json_valid(ae.payload_json)"
                    " ORDER BY ae.event_id DESC LIMIT 1), '') != '')"
                    " ORDER BY created_at DESC, task_id DESC LIMIT 1",
                    (task["conversation_id"], task["tenant_id"]),
                ).fetchone()
                is_newest = newest is not None and newest[0] == args.task
                set_conversation_meta(conn, task["conversation_id"], task["tenant_id"], ts,
                                      title=args.title, recap=args.recap,
                                      next_action=("__keep__" if args.glance else ((args.next if args.next else None) if is_newest else "__keep__")),
                                      force=args.revise_summary)
                # replace_mode skips the pending-ask sweep and conversation_meta
                # update above — a receipt replacement is scoped to the answer
                # fields the spec names (result_summary/result_short/
                # result_structured) plus the audit event, not a second full
                # completion pass over conversation-level state that the
                # original (wrong) closure already settled.
    finally:
        conn.close()

    # Response-ready page: the ledger row alone sat invisible until the app was
    # opened (2026-09-11) — the mirror is what reaches the operator.
    if not args.glance:
        fire_attention_ping(
            args.title or f"Task done — {args.task}",
            attention_body(args.short, args.summary, args.recap),
        )
    if origin_topic:
        fire_origin_delivery(origin_topic, args.task, args.summary)

    result = {"task_id": args.task, "state": "done", "ref_id": ref_id,
              "cancelled_pending_inputs": cancelled_pending_inputs}
    if parked_closed:
        result["parked_covered"] = parked_closed
    if attached:
        result["attachments"] = [name for name, _ in attached]
        result["attachment_paths"] = [path for _, path in attached]
    if suggested_items:
        result["suggested_items"] = suggested_items
    if result_structured_json:
        result["result_structured"] = True
    if all_suggest_dropped:
        # The answer wrote; the chips did not. Non-zero so the worker sees it,
        # but the completion already landed — chips never block the answer.
        result["suggested_items_dropped"] = len(args.suggest)
        print(json.dumps({"ok": True, **result}))
        raise SystemExit(1)
    emit(result)


if __name__ == "__main__":
    main()
