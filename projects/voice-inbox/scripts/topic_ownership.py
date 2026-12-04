"""Topic ownership at every python `routed_to` writer (account-isolation
SPEC §3.9.6, WP-9, 2026-11-26).

ONE python twin of the TS rule (pa/src/lib/topic-registry.ts
`registryRowOwner` / `topicOwnershipAllows`): a task's owner is `null` for an
operator-role tenant, else its `tenant_id`; a write of `routed_to = K` is
allowed iff K is the inbox key or the registry row's owner equals the task
owner. A disallowed target is REPLACED by the inbox key — never an error (a
refusal would loop the fallback). The one exception is P5's member
`--self-reroute` refusal (C35), which lives in route_task.py and keeps its
own refusal for a key she does not own.

Imported by route_task.py AND task_complete.py — one module, never a second
implementation. Stdlib only. Reads NO environment itself: every caller
passes its own `pa_home()` (there must never be a third PA_HOME resolver).
`tenant_role` is the fail-closed role read ('member' on a missing row, table
or any sqlite fault — the inverse failure is a leak); route_task.py keeps
its own `tenant_role_for` (the ledger-open twin) and this module never
imports route_task.

Registry row ownership (§3.9.2, three outcomes — identical to the TS
`registryRowOwner`): no `tenant` key ⇒ `None` (operator-owned); `tenant` a
non-empty string ⇒ that string; present but not a non-empty string ⇒
`'!invalid'` (owned by nobody — every ownership check refuses it). A missing
row, a legacy bare-string row, or any unreadable file/shape also reads
`None` (operator-owned), exactly like the TS exact-key lookup.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys

# C26: the inbox key is CONFIG (`voice_inbox.inbox_topic`), never a
# hardcoded literal — unset/malformed config reads the "0_0" default.
DEFAULT_INBOX_KEY = "0_0"

# S8 shared ownership strings (spec-owned; WP-1 and WP-9's tests copy these
# bytes — §8 B9).
OWNERSHIP_REASON_MEMBER = "Placed in your inbox."
OWNERSHIP_REASON_OPERATOR = "Placed in the inbox: the chosen topic belongs to another account."

# The one [INFO] line a retarget prints on stderr (S8).
_OWNERSHIP_STDERR = "[INFO] topic ownership: {orig} -> {inbox}"

# §3.9.2: a row whose `tenant` is present but not a non-empty string.
_INVALID_OWNER = "!invalid"


def tenant_role(conn, tenant_id: str) -> str:
    """Fail-closed role read against an OPEN ledger handle: SELECT
    tenants.role; a missing row, missing table, or any sqlite fault reads
    'member' — the inverse failure is a leak. 'operator' only on an explicit
    role='operator' row. Twin of route_task.tenant_role_for (which stays in
    route_task.py) and the TS tenants' role readers."""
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


def read_inbox_topic(pa_home_path: str) -> str:
    """`voice_inbox.inbox_topic` from <pa_home_path>/config.yaml, as a
    canonical `<chatId>_<threadId>` key; unset/malformed ⇒ "0_0" (C26).

    The same bounded stdlib line-scanner discipline as route_task.py's
    read_global_default_topic, but the key list is ("inbox_topic",) ONLY —
    `default_topic` is a DIFFERENT key and must never be consulted here (the
    pin-less default and the ownership fallback are separate facts). Never
    raises."""
    path = os.path.join(pa_home_path, "config.yaml")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return DEFAULT_INBOX_KEY
    in_block = False
    value: str | None = None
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
        key = "inbox_topic"
        if stripped.startswith(key + ":") and value is None:
            raw = stripped[len(key) + 1:].strip()
            hash_idx = raw.find("#")
            if hash_idx != -1:
                raw = raw[:hash_idx].strip()
            if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ("'", '"'):
                raw = raw[1:-1]
            value = raw
    if not value:
        return DEFAULT_INBOX_KEY
    chat_str, sep, thread_str = value.rpartition("_")
    if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
        return DEFAULT_INBOX_KEY
    return f"{int(chat_str)}_{int(thread_str)}"


def registry_row_owner(key: str, pa_home_path: str) -> str | None:
    """The §3.9.2 owner of the registry row `key` names — tolerant read of
    <pa_home_path>/telegram-topic-names.json (`{chat: {thread: row}}`; the
    key is parsed with `rpartition("_")`). Three outcomes: no `tenant` key ⇒
    None (operator-owned); `tenant` a non-empty string ⇒ that string;
    present but not a non-empty string ⇒ '!invalid' (owned by nobody). A
    missing row, a legacy bare-string row, or any unreadable file/malformed
    JSON/non-object shape ⇒ None — a config fault never widens past
    operator-owned and never raises."""
    chat_str, sep, thread_str = (key or "").rpartition("_")
    if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
        return None
    path = os.path.join(pa_home_path, "telegram-topic-names.json")
    try:
        with open(path, encoding="utf-8") as fh:
            registry = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(registry, dict):
        return None
    chat = registry.get(chat_str)
    if not isinstance(chat, dict):
        return None
    row = chat.get(thread_str)
    if not isinstance(row, dict):
        return None
    if "tenant" not in row:
        return None
    tenant = row["tenant"]
    if isinstance(tenant, str) and tenant:
        return tenant
    return _INVALID_OWNER


def ownership_allows(topic: str, tenant_role: str, tenant_id: str,
                     pa_home_path: str) -> bool:
    """SPEC §3.9.6 rule: the inbox key is open to any task owner; anything
    else requires the row's owner to equal the task owner (`None` for an
    operator-role tenant, else the tenant id). '!invalid' rows therefore
    refuse everyone."""
    if topic == read_inbox_topic(pa_home_path):
        return True
    task_owner = None if tenant_role == "operator" else tenant_id
    return registry_row_owner(topic, pa_home_path) == task_owner


def enforce_topic_ownership(effective_topic: str, reason: str, tenant_role: str,
                            tenant_id: str, pa_home_path: str) -> tuple[str, str, bool]:
    """The writer-side gate: an allowed target returns
    (effective_topic, reason, False) untouched; a disallowed one is replaced
    by the inbox key with the S8 reason for the role and one [INFO] line on
    stderr — never an error (a refusal would loop the fallback)."""
    if ownership_allows(effective_topic, tenant_role, tenant_id, pa_home_path):
        return effective_topic, reason, False
    inbox = read_inbox_topic(pa_home_path)
    new_reason = (OWNERSHIP_REASON_OPERATOR if tenant_role == "operator"
                  else OWNERSHIP_REASON_MEMBER)
    print(_OWNERSHIP_STDERR.format(orig=effective_topic, inbox=inbox), file=sys.stderr)
    return inbox, new_reason, True
