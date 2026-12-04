#!/usr/bin/env python3
"""Read-only diagnostic: did a ROUTED voice-inbox task's work actually happen?

    python "<repo>/projects/voice-inbox/scripts/check_routed_work.py" --task vi-x

Prints ONE JSON object to stdout and never writes anything — not the ledger,
not any topic file. Built after incident vi-df5b56f7470a (2026-09-27): a
worker saw nothing from a routed task in the ledger's own destination-topic
rows and concluded the routed work "never ran," then (a) overwrote the task's
card with raw SQL and (b) queued a duplicate redo. The work HAD run — the
destination topic's own thread record (`~/.pa/topic-threads/<routed_to>.json`,
field `lastResult`) held the full answer, and nothing before this script
checked that file before declaring a redo necessary.

Output shape:
    {"task_id": "...", "state": "...", "routed_to": "..."|null,
     "ran": "yes"|"no"|"unknown", "evidence": [{"source": "...", "detail": "..."}]}

Sources consulted, in order (§ below has the exact rule for each):
  (a) the ledger task row + its events — a destination `task.completed` event
      landing after the routing `task.routed` event, whose current result text
      does not read like a bare routing receipt.
  (b) `~/.pa/topic-threads/<routed_to>.json` — the dispatch-tracker thread
      records for the destination topic. A record REFERENCES this task via
      its `voiceTaskIds` array (the field the real incident's thread record
      actually carried — `t-1.voiceTaskIds: ["vi-df5b56f7470a"]`); as a
      fallback for older/manually-created records with no `voiceTaskIds`
      field, the task id appearing verbatim inside the record's `goal` text
      also counts (the routing injection embeds
      "[Voice task <task_id> routed from inbox ...]" at the top of `goal`,
      so a substring match on a 12-hex task id has negligible collision
      risk). LIMIT: a record predating this convention, with the id nowhere
      in its text and no `voiceTaskIds` field, cannot be linked and is
      invisible to this check — the same blind spot the incident exposed
      one layer up; this script narrows it but cannot close it completely.
  (c) `~/.pa/topic-tasks/<routed_to>.json` (queued follow-ups) and
      `<routed_to>.running.json` (dispatched-but-not-yet-closed follow-ups) —
      matched the same way, by task id substring inside `title`/`prompt`
      (these records carry no task-id field of their own either).

LIMIT (narrowed in unified routing brain phase D): a PWA-channel `routed_to`
(a `0_*` lane key) keeps its thread records in
`~/.pa/voice-inbox/lane-threads/<key>.json`, and source (b) reads that file
for `0_*` keys. For source (c) (topic tasks never exist for `0_*` keys), the
files do not exist, which degrades safely to "unknown" (never a false "no").

Verdict rule:
  ran = "yes" if ANY matched thread/task record has a completed status
        ("done") or a non-empty `lastResult`.
  ran = "no"  only if the destination topic-threads AND topic-tasks files
        exist, NONE of their records reference the task, AND the ledger
        shows no destination completion (source a).
  ran = "unknown" otherwise — including when the destination files do not
        exist yet, or a matched record is still running/queued (never a
        redo verdict either way; report the running evidence and wait).

Exit codes: 0 on any valid task id (ran may be yes/no/unknown); 2 when the
task id is not found in the ledger (or the ledger itself is missing/not yet
initialized — the caller cannot tell those apart from "unknown task" either,
so both are refused the same way).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from typing import Any, NoReturn

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _member_tenant_guard  # noqa: E402  (member-tenant fence, C32)


def pa_home() -> str:
    """PA_HOME from env or ~/.pa (same resolution as the other pa python helpers)."""
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


def ledger_path() -> str:
    return os.path.join(pa_home(), "voice-inbox", "ledger.sqlite")


def topic_threads_path(routed_to: str, tenant_id: str | None = None) -> str:
    # Unified routing brain phase D: a pwa lane key (chat 0) keeps its thread
    # records in the voice-inbox engine's own root. WP-7 (member-tenant leak
    # fence): a member task's records live in the SUFFIXED store file
    # `<key>.t-<tenant>.json` — read it first whenever the task's tenant id is
    # known, falling back to the unsuffixed file so an operator-shape record
    # (or a pre-wave orphan) never produces a false "no". The store key is
    # `<routed_to>.<tenant_id>` — the tenant id carries its own `t-` (pa
    # lane-key.ts memberLaneStoreKey); a second `t-` here named a file the
    # producer never writes (leak-fence code recheck, 2026-11-23).
    if re.fullmatch(r"0_\d+", routed_to):
        base = os.path.join(pa_home(), "voice-inbox", "lane-threads", routed_to)
        if tenant_id:
            suffixed = f"{base}.{tenant_id}.json"
            # A member caller never falls back to the operator's unsuffixed
            # store (C32 verify, 2026-11-23): her records live only in the
            # suffixed file, so a missing one is "no thread file", not the
            # operator's lane.
            if os.path.exists(suffixed) or _member_tenant_guard.is_member():
                return suffixed
        return f"{base}.json"
    return os.path.join(pa_home(), "topic-threads", f"{routed_to}.json")


def topic_tasks_queue_path(routed_to: str) -> str:
    return os.path.join(pa_home(), "topic-tasks", f"{routed_to}.json")


def topic_tasks_running_path(routed_to: str) -> str:
    return os.path.join(pa_home(), "topic-tasks", f"{routed_to}.running.json")


for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError, OSError):
        pass


def emit(result: dict[str, Any]) -> None:
    print(json.dumps(result, ensure_ascii=False))


def fail_unknown(task_id: str, detail: str) -> NoReturn:
    """Unknown-task shape: still a valid JSON object, exit 2."""
    emit({
        "task_id": task_id,
        "state": "unknown",
        "routed_to": None,
        "ran": "unknown",
        "evidence": [{"source": "ledger", "detail": detail}],
    })
    raise SystemExit(2)


# A receipt-shaped completion text. This MUST mirror task_complete.py's own
# receipt_summary_refusal gate exactly (its RECEIPT_MARKER_RE): that gate
# refuses ONLY on the "Command output"/"exit 0"/'{"ok"' structural markers —
# the verb prefix (routed/done. task/transcribed and routed) is used there
# solely to word the refusal message, never to decide it, specifically so an
# honest "Routed to billing; the refund is confirmed" outcome is never
# refused (task_complete.py's own comment names that exact sentence as the
# case that must pass). An earlier version of this function used the verb
# prefix alone as its check, which misclassified precisely that shape of
# genuine answer as a routing receipt — the dangerous false "no" this script
# exists to prevent, since task_complete.py is the only ledger writer and
# every result_summary it accepts has already cleared the marker gate: once
# a completion event lands with non-empty text, it is a real answer
# regardless of which verb it happens to open with. We only ever see the
# CURRENT text, not the historical one at each completion, so this stays
# best-effort corroborating evidence, never the sole basis for a verdict.
_RECEIPT_MARKER_RE = re.compile(r'Command output|exit 0|\{"ok"', re.IGNORECASE)


def looks_like_routing_receipt(text: str | None) -> bool:
    if not text or not text.strip():
        return True
    return bool(_RECEIPT_MARKER_RE.search(text.strip()))


def load_ledger_evidence(task_id: str) -> tuple[dict[str, Any], list[dict[str, str]], bool]:
    """Returns (task row as dict, evidence entries, ledger_destination_completion).

    Exits (via fail_unknown) when the ledger is missing or the task is not found.
    """
    path = ledger_path()
    if not os.path.exists(path):
        fail_unknown(task_id, "ledger missing: start the server first")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=3)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(
            "SELECT task_id, state, routed_to, tenant_id, result_summary, result_short"
            " FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        if row is None:
            fail_unknown(task_id, f"task not found: {task_id}")
        task = dict(row)
        events = [dict(r) for r in conn.execute(
            "SELECT kind, ts, payload_json FROM events WHERE task_id = ? ORDER BY ts",
            (task_id,)).fetchall()]
    finally:
        conn.close()

    routed_events = [e for e in events if e["kind"] == "task.routed"]
    completed_events = [e for e in events if e["kind"] == "task.completed"]
    evidence: list[dict[str, str]] = []
    ledger_destination_completion = False
    if not routed_events:
        evidence.append({
            "source": "ledger",
            "detail": f"task has never been routed (state={task['state']!r}, "
                      f"{len(completed_events)} completion event(s))",
        })
    else:
        routed_ts = routed_events[0]["ts"]
        after_routing = [e for e in completed_events if e["ts"] > routed_ts]
        result_text = task.get("result_summary") or task.get("result_short") or ""
        real_answer = not looks_like_routing_receipt(result_text)
        if after_routing and real_answer:
            ledger_destination_completion = True
            evidence.append({
                "source": "ledger",
                "detail": f"{len(after_routing)} task.completed event(s) after routing, "
                          "and the current result text does not read as a bare routing receipt",
            })
        elif after_routing:
            evidence.append({
                "source": "ledger",
                "detail": f"{len(after_routing)} task.completed event(s) after routing, but "
                          "the current result text still reads as a routing receipt",
            })
        else:
            evidence.append({
                "source": "ledger",
                "detail": f"task routed to {task['routed_to']!r} at {routed_ts}; "
                          "no completion event has landed since",
            })
    return task, evidence, ledger_destination_completion


def _references_task(text: Any, task_id: str) -> bool:
    return isinstance(text, str) and task_id in text


def load_thread_evidence(routed_to: str, task_id: str,
                         tenant_id: str | None = None) -> tuple[list[dict[str, str]], bool, bool, bool]:
    """Returns (evidence entries, file_exists, any_reference, says_yes)."""
    path = topic_threads_path(routed_to, tenant_id)
    if not os.path.exists(path):
        return ([{"source": "topic-threads",
                   "detail": f"{path} does not exist — no destination thread file for this topic yet"}],
                False, False, False)
    try:
        with open(path, "r", encoding="utf-8") as fh:
            registry = json.load(fh)
    except (OSError, ValueError) as exc:
        return ([{"source": "topic-threads", "detail": f"could not read {path}: {exc}"}],
                True, False, False)
    if not isinstance(registry, dict):
        return ([{"source": "topic-threads", "detail": f"{path} is not a JSON object"}],
                True, False, False)

    evidence: list[dict[str, str]] = []
    any_reference = False
    says_yes = False
    for thread_id, record in registry.items():
        if not isinstance(record, dict):
            continue
        voice_task_ids = record.get("voiceTaskIds")
        linked = isinstance(voice_task_ids, list) and task_id in voice_task_ids
        link_kind = "voiceTaskIds"
        if not linked:
            linked = _references_task(record.get("goal"), task_id)
            link_kind = "goal text"
        if not linked:
            continue
        any_reference = True
        status = record.get("status")
        last_result = record.get("lastResult")
        has_result = isinstance(last_result, str) and bool(last_result.strip())
        completed = status == "done"
        if completed or has_result:
            says_yes = True
        evidence.append({
            "source": "topic-threads",
            "detail": (f"thread {thread_id} references this task (linked via {link_kind}); "
                       f"status={status!r}, lastResult "
                       f"{'non-empty (' + str(len(last_result.strip())) + ' chars)' if has_result else 'empty'}"),
        })
    if not any_reference:
        evidence.append({
            "source": "topic-threads",
            "detail": f"{path} exists but no thread record references {task_id}",
        })
    return evidence, True, any_reference, says_yes


def load_topic_task_evidence(routed_to: str, task_id: str) -> tuple[list[dict[str, str]], bool, bool, bool]:
    """Returns (evidence entries, files_exist, any_reference, any_running)."""
    queue_path = topic_tasks_queue_path(routed_to)
    running_path = topic_tasks_running_path(routed_to)
    queue_exists = os.path.exists(queue_path)
    running_exists = os.path.exists(running_path)
    if not queue_exists and not running_exists:
        return ([{"source": "topic-tasks",
                   "detail": f"neither {queue_path} nor {running_path} exists for this topic"}],
                False, False, False)

    evidence: list[dict[str, str]] = []
    any_reference = False
    any_running = False

    def _scan(path: str, label: str) -> None:
        nonlocal any_reference, any_running
        if not os.path.exists(path):
            return
        try:
            with open(path, "r", encoding="utf-8") as fh:
                records = json.load(fh)
        except (OSError, ValueError) as exc:
            evidence.append({"source": "topic-tasks", "detail": f"could not read {path}: {exc}"})
            return
        if not isinstance(records, list):
            evidence.append({"source": "topic-tasks", "detail": f"{path} is not a JSON array"})
            return
        for record in records:
            if not isinstance(record, dict):
                continue
            if not (_references_task(record.get("title"), task_id)
                    or _references_task(record.get("prompt"), task_id)):
                continue
            any_reference = True
            status = record.get("status")
            if status in ("running", "parked", "ready"):
                any_running = True
            evidence.append({
                "source": "topic-tasks",
                "detail": f"{label} record {record.get('id', '?')!r} references this task "
                          f"(status={status!r})",
            })

    _scan(queue_path, "queued")
    _scan(running_path, "running-store")

    if not any_reference:
        evidence.append({
            "source": "topic-tasks",
            "detail": f"queue/running files exist for {routed_to} but no record references {task_id}",
        })
    return evidence, (queue_exists and running_exists), any_reference, any_running


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task", required=True, help="voice-inbox task id (vi-<12 hex>)")
    args = parser.parse_args(argv)
    task_id = args.task
    _member_tenant_guard.guard_task(task_id)

    task, ledger_evidence, ledger_destination_completion = load_ledger_evidence(task_id)
    routed_to = task.get("routed_to")
    evidence: list[dict[str, str]] = list(ledger_evidence)

    if not routed_to:
        emit({
            "task_id": task_id,
            "state": task["state"],
            "routed_to": None,
            "ran": "unknown",
            "evidence": evidence,
        })
        return

    thread_evidence, thread_files_exist, thread_any_ref, thread_says_yes = load_thread_evidence(
        routed_to, task_id, task.get("tenant_id"))
    task_evidence, task_files_exist, task_any_ref, task_any_running = load_topic_task_evidence(routed_to, task_id)
    evidence += thread_evidence + task_evidence

    if thread_says_yes:
        ran = "yes"
    elif ledger_destination_completion:
        ran = "yes"
    elif thread_files_exist and task_files_exist and not thread_any_ref and not task_any_ref:
        ran = "no"
    else:
        ran = "unknown"
        if task_any_running:
            evidence.append({
                "source": "topic-tasks",
                "detail": "a matched record is still running/queued — not yet decided, do not redo",
            })

    emit({
        "task_id": task_id,
        "state": task["state"],
        "routed_to": routed_to,
        "ran": ran,
        "evidence": evidence,
    })


if __name__ == "__main__":
    main()
