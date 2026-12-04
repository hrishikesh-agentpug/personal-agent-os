#!/usr/bin/env python3
"""Create a new voice-inbox task inside an EXISTING conversation, then route it.

Invoked BY the telegram-bot's reminder-resume-drain (AI-conversation-context
reminder fix, 2026-09-12) when a fired reminder's resume_action is a
voice_inbox_resume rather than a topic_resume: the pending decision the
reminder is about lives in a voice-inbox UI conversation, so resuming it must
land as a new task in THAT SAME conversation_id — not a raw Telegram message
injected into whatever topic the conversation last happened to be routed to
(topic_resume's mechanism, which has no concept of a voice-inbox
conversation id at all).

    python create_conversation_task.py --conversation-id vi-x --text "<prompt>" [--origin operator --origin-topic=<chatId>_<threadId>] [--decision-json '<json>'] [--trigger-summary '<plain human sentence>']

The INSERT shape mirrors createTask (projects/voice-inbox/src/ledger.ts) —
never hand-built beyond that mirror — reusing route_task.py's own shared
ledger helper (open_ledger/now_iso/make_ref_id) rather than re-implementing
it. The new task is routed immediately to the conversation's last-known topic
via route_task.py itself (a subprocess call, same script the deterministic
fallback's handleReceived shells out to for a stuck 'received' task), so the
resumed turn does not sit waiting for the next inbox-topic worker sweep.

The `orchestration` origin was RETIRED 2026-10-28 (the detached free stack
waterfall is an internal construct of the operator turn; the user sees ONE
turn, and the run's progress posts into that turn's task id). It is no
longer a legal --origin here and no writer mints it; `--summary`/`--queue`
went with it. Historic rows carrying the marker are ordinary data.

Prints one line of JSON:
    {"ok": true, "task_id": "vi-...", "routed_to": "<chatId>_<threadId>"|null}
    {"ok": false, "error": "..."}
"""
from __future__ import annotations

import argparse
import json
import re
import secrets
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from route_task import (  # noqa: E402
    open_ledger, now_iso, make_ref_id,
)

CONVERSATION_ID_RE = re.compile(r"^vi-[0-9a-f]{12}$")
TOPIC_KEY_RE = re.compile(r"^-?\d+_\d+$")

# WP-L readable triggers (2026-11-06): the user-readable trigger summary rides
# the task.received payload under `trigger` — the machine prompt in
# request_text stays the worker-facing text (BOTH are stored). One display
# line: newlines/tabs collapse, edges strip, and anything past 300 chars
# truncates on a word boundary with an ellipsis (the task_telemetry tail
# rule). A blank trigger stores as NO key — the renderer's SYSTEM_TURN_LABEL
# fallback shows, exactly like omitting the flag.
TRIGGER_SUMMARY_MAX_CHARS = 300


def sanitize_trigger_summary(raw: str | None) -> str:
    text = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not text:
        return ""
    if len(text) <= TRIGGER_SUMMARY_MAX_CHARS:
        return text
    return re.sub(r"\s+\S*$", "", text[: TRIGGER_SUMMARY_MAX_CHARS - 1]) + "…"


def mint_task_id() -> str:
    """`vi-<12 hex>` — same shape as ledger.ts's mintTaskId, minted by this writer."""
    return "vi-" + secrets.token_hex(6)


def create_conversation_task(conversation_id: str, text: str | None, origin: str = "system",
                             origin_topic: str | None = None, decision_json: str | None = None,
                             trigger_summary: str | None = None) -> dict:
    if not CONVERSATION_ID_RE.match(conversation_id):
        return {"ok": False, "error": "conversation_id must match vi-<12 hex>"}
    if origin not in ("operator", "system"):
        return {"ok": False, "error": "origin must be operator or system"}
    if trigger_summary and origin != "system":
        return {"ok": False, "error": "--trigger-summary applies only to --origin system"}
    if origin_topic is not None and origin != "operator":
        return {"ok": False, "error": "--origin-topic requires --origin operator"}
    if origin_topic is not None and (not TOPIC_KEY_RE.match(origin_topic) or origin_topic.startswith("0_")):
        return {"ok": False, "error": "origin_topic must be a <chatId>_<threadId> key outside chat 0"}
    # No upper bound (vi-39ab14f84f14, 2026-09-13): mirrors POST /tasks's
    # default-unlimited text semantics — caps are opt-in config, and this
    # direct-to-ledger writer has no config plumbing, so only emptiness rejects.
    if not isinstance(text, str) or len(text) < 1:
        return {"ok": False, "error": "text must be a non-empty string"}

    conn = open_ledger()
    try:
        # Root-lineage order (WP-5/WP-9, 2026-11-14 stale-replay incident
        # vi-b54bcd61ec42; deep-recheck F1): the task's OWN routed_to, else the
        # conversation ROOT's — never the newest member's. The old
        # newest-member scan let a stranded NULL-routed replay or a 0_0-parked
        # poisoned row stamp every follow-up this script creates. NULL/empty
        # values are skipped, never inherited; every lookup is tenant-scoped.
        # plans/2026-10-30-answer-completeness-SPEC.md WP-E (a4b7c22): the
        # watch-expiry consumer is armed with a TASK id, which for a follow-up
        # turn is not the conversation root — resolve it to its conversation
        # first (task_id == conversation_id for a root, so the root lookup is
        # naturally skipped when the armed id IS the root).
        own_row = conn.execute(
            "SELECT task_id, tenant_id, conversation_id, routed_to FROM tasks WHERE task_id = ?",
            (conversation_id,),
        ).fetchone()
        if own_row is None:
            return {"ok": False, "error": f"no task found for conversation_id={conversation_id}"}
        tenant_id = own_row["tenant_id"]
        if own_row["conversation_id"]:
            conversation_id = own_row["conversation_id"]
        routed_to = own_row["routed_to"]
        if not routed_to and own_row["task_id"] != conversation_id:
            root_row = conn.execute(
                "SELECT routed_to FROM tasks WHERE tenant_id = ? AND task_id = ?"
                " AND routed_to IS NOT NULL AND routed_to != ''",
                (tenant_id, conversation_id),
            ).fetchone()
            if root_row is not None:
                routed_to = root_row["routed_to"]

        task_id = mint_task_id()
        ts = now_iso()
        # origin:'system' marks machine-authored turns (the reminder resume —
        # the default); the app hides their request bubble. --origin operator
        # (phase-B WP-B11: a Telegram turn joining this app conversation)
        # writes NO origin key, so the operator's own words stay visible, and
        # origin_topic makes task_complete.py post the answer back there.
        received_payload: dict = {"source": "text", "chars": len(text)}
        if origin == "system":
            received_payload["origin"] = origin
            # WP-L (2026-11-06): the user-readable trigger summary — what this
            # machine turn IS, in plain language — rides next to the machine
            # prompt; the PWA shows it in the request area (createTask's retry
            # path never carries one; the payload key simply stays absent).
            trigger = sanitize_trigger_summary(trigger_summary)
            if trigger:
                received_payload["trigger"] = trigger
        if origin_topic is not None:
            received_payload["origin_topic"] = origin_topic
        with conn:
            # Mirrors createTask (src/ledger.ts): source='text',
            # conversation_id explicit (joins the EXISTING conversation, never
            # self-rooted) — the two fields this writer diverges on from that
            # function's defaults.
            # v24 snapshot rule (operator model select, 2026-11-13): the
            # conversation's pick rides EVERY new turn — read raw JSON-TEXT
            # from conversation_meta (no parsing, no validation; the write was
            # validated at the endpoint), NULL when the row is absent. BOTH
            # origins snapshot: the pick governs system-origin turns too.
            # task_complete.py --create (skill deliverables) deliberately does
            # NOT snapshot — skill cards are not dispatched turns.
            meta_row = conn.execute(
                "SELECT manual_select FROM conversation_meta"
                " WHERE conversation_id = ? AND tenant_id = ?",
                (conversation_id, tenant_id),
            ).fetchone()
            manual_select = meta_row["manual_select"] if meta_row is not None else None
            conn.execute(
                "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
                " state, created_at, updated_at, conversation_id, steer_mode, manual_select)"
                " VALUES (?, ?, 'text', NULL, ?, 'received', ?, ?, ?, NULL, ?)",
                (task_id, tenant_id, text, ts, ts, conversation_id, manual_select),
            )
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
                " VALUES (?, ?, ?, 'task.received', NULL, ?, ?)",
                (tenant_id, task_id, make_ref_id(), json.dumps(received_payload), ts),
            )
    finally:
        conn.close()

    if routed_to and TOPIC_KEY_RE.match(routed_to):
        reason = ("Continued here from a message you sent elsewhere" if origin == "operator"
                  else "Resumed by a reminder into the conversation it was created from")
        result = subprocess.run(
            [sys.executable, str(Path(__file__).resolve().parent / "route_task.py"),
             "--task", task_id, "--topic", routed_to, "--reason", reason,
             *(["--decision-json", decision_json] if decision_json is not None else [])],
            capture_output=True, text=True,
        )
        if result.returncode != 0:
            # The task row is real and visible in the conversation either way
            # (fail-open, same convention as the deterministic fallback's
            # reroute-append-failed path) — routing can retry later via the
            # normal stale-routed sweep.
            return {"ok": True, "task_id": task_id, "routed_to": None,
                    "route_error": (result.stderr or result.stdout).strip()[-500:]}
        return {"ok": True, "task_id": task_id, "routed_to": routed_to}

    return {"ok": True, "task_id": task_id, "routed_to": None}


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--conversation-id", required=True)
    parser.add_argument("--text",
                        help="the turn's request text (REQUIRED)")
    parser.add_argument("--origin", choices=("operator", "system"), default="system",
                        help="who wrote --text: 'system' (default; the reminder resume — the app "
                             "hides the request bubble) or 'operator' (the operator's own message "
                             "joining from another surface — shown as theirs). The retired "
                             "'orchestration' origin (2026-10-28) is refused")
    parser.add_argument("--origin-topic",
                        help="with --origin operator: the chat topic the message came from; the "
                             "answer is also posted back there. PASS IT AS --origin-topic=<key>: a "
                             "supergroup chat id is negative, and the space form makes argparse read "
                             "the value as an option and exit 2")
    parser.add_argument("--decision-json",
                        help="the routing brain's decision, passed through to route_task.py")
    parser.add_argument("--trigger-summary",
                        help="with --origin system (the default): a plain human sentence saying "
                             "what this machine turn IS and why — shown to the operator in the "
                             "request area while --text stays the worker-facing machine prompt. "
                             "Derive it from the arm's --title/--short/--label, never the raw "
                             "prompt (WP-L, 2026-11-06)")
    args = parser.parse_args(argv)

    result = create_conversation_task(args.conversation_id, args.text, args.origin, args.origin_topic,
                                      args.decision_json, args.trigger_summary)
    print(json.dumps(result))
    sys.exit(0 if result.get("ok") else 1)


if __name__ == "__main__":
    main()
