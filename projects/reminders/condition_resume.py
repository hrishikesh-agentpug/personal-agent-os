"""
Condition-gated resume: "wait for a condition, then run an action" as a
callable capability instead of hand-composed reminder text each time.

Built on top of the existing AI-185 executable-reminder mechanism
(`add_reminder.py --resume-action-json`, `resume_action.type == "voice_inbox_resume"`)
— it does not add any new trust surface. The `voice_inbox_resume` prompt injected
at fire time is always the short, fixed "run `condition_resume.py check --id
<id>` and follow the printed instructions" string; the caller-supplied
condition/action text lives in the state file and is rendered by `check`
each time, so nothing beyond today's resume_action mechanism gets a new way
to reach the topic as a live turn.

This is deliberately NOT a replacement for `watch_job` (pa/src/lib/watch-jobs.ts):
watch_job polls a closed, read-only check vocabulary on a cheap 60s tick and
only ever NOTIFIES on completion (by design — see that file's header comment
on why its completion action is fixed, not LLM-supplied). Use watch_job when
a plain notification is enough and the condition is one of its five check
types. Use this module when the condition needs interpretation (e.g. "is
this claim free") and/or completion should autonomously DO something, not
just notify — that need is what the scroll-restoration fix's ad hoc reminder
self-rearm loop was solving one-off; this generalizes it.

Two app delivery targets, one capability (the Telegram `--chat-id`/`--thread-id`
target and its `topic_resume` payload are retired and refused):

- `--conversation-id vi-<12 hex>` or `--new-card --title … --short …` — a
  voice-inbox conversation, resumed with `voice_inbox_resume`. `--new-card`
  mints the host card itself (one `task_complete.py --create` call), so
  arming a durable follow-up the operator can see in the app is a single
  command instead of a hand-run card + reminder pair. The card is created
  `--quiet` by default (AI-430): internal checks never page on success;
  `--no-quiet` restores the page for a genuine needs-you card.

The two targets are mutually exclusive. A voice-inbox row still needs a
non-empty `chat_id` in the reminder store — `process_reminders.py` skips any
due reminder without one BEFORE queueing its resume payload — but the value is
inert for routing: the bot's `reminder-resume` drain type-branches on
`resume_action.type` before its chat_id/allowedChatIds gate, and routes by
`conversation_id`. It is resolved as `PA_CONDITION_RESUME_NOTICE_CHAT`
(`<chatId>` or `<chatId>_<threadId>`) when set, else the placeholder
`voice-inbox`: non-empty, so the row is never silently dropped, but not a
deliverable chat, so the dispatch notice the processor sends after queueing
fails (the queue append already happened, so the resume itself is unaffected).
Set the var for a notice that lands.

The resume prompt printed to the operator is a single user-readable line:

`Automatic follow-up [cr-<id>]: <label>. It resumes on its own once its waiting condition is met. If you are the resumed worker, run: python "<SCRIPT_PATH>" check --id <cr_id> and follow the printed instructions.`

When no label is passed, `Scheduled follow-up` is used instead. The literal
`[cr-<8hex>]` bracket and the full exact command with the real `SCRIPT_PATH`
are load-bearing (scheduled-arms.ts parsing; worker execution).

State lives at `~/.pa/condition-resume/<id>.json`, one file per armed
condition. Small and human-inspectable; no daemon, no automatic pruning —
`resolve` marks a row done in place and `list` shows what's outstanding.

Member accounts (escalation fence, 2026-11-23): the fired turn runs in the
tenant that owns the target conversation and `check` hands it the arm's
condition/action text as instructions, so a member-context process
(PA_WORKER_TENANT_ROLE=member or a non-operator PA_VOICE_INBOX_TENANT) arms
ONLY into a conversation proven in its own tenant (every unverifiable branch
fails closed), refuses outright when the member role carries no member
tenant, and sees/touches only arms stamped with its tenant; operator-context
`check` refuses to render a member-stamped arm. The fence keys on env the
member's own command line could rewrite — the tenant-read-guard hook denies
member commands that name these variables (claude workers only). Backstop:
a caller whose process ancestry reaches a member-stamped worker-pids entry is
bound to that member's tenant whatever its env says (and refused --new-card);
see "Member ancestry fence" below for what ancestry can and cannot prove.
Every member refusal is the one MEMBER_REFUSAL sentence: missing, malformed
and foreign ids read identically, and resolver warnings never reach stderr.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from secrets import token_hex

import add_reminder

pa_home = os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")
STATE_DIR = os.path.join(pa_home, "condition-resume")

SCRIPT_PATH = str(Path(__file__).resolve()).replace("\\", "/")

# The voice-inbox worker scripts, derived from this file's own location so the
# module works from a clone at any path (never a hard-coded drive). Resolved
# per call so a test (or a different deployment) can redirect it.
_VOICE_INBOX_SCRIPTS = str(
    (Path(__file__).resolve().parents[1] / "voice-inbox" / "scripts")
).replace("\\", "/")


def _voice_inbox_script(name: str) -> str:
    override = os.environ.get("PA_TASK_COMPLETE_SCRIPT")
    if override and name == "task_complete.py":
        return override
    return os.path.join(_VOICE_INBOX_SCRIPTS, name).replace("\\", "/")


# Mirrors add_reminder.VOICE_INBOX_CONVERSATION_ID_RE. The mint is separately
# validated by add_reminder's own validator, so this is the early, friendly
# refusal — never the only gate.
VOICE_INBOX_CONVERSATION_ID_RE = r"^vi-[0-9a-f]{12}$"
CARD_TITLE_MAX = 60
CARD_SKILL_RE = r"^[a-z0-9][a-z0-9-]{0,63}$"
NOTICE_CHAT_DEFAULT = "voice-inbox"

# The card writer (task_complete.py --create) may ask the routing brain where a
# homeless card belongs (voice_inbox.filing_placement), a subprocess whose own
# default budget (150 s) exceeds this caller's. 2026-10-06: on a loaded machine
# that ask ran past 60 s, so `arm --new-card` timed out and no card landed. The
# writer is handed a filing budget strictly below its outer timeout; a timed-out
# ask degrades to "keep a new conversation", never to a failed card.
CARD_WRITER_TIMEOUT_S = 60
CARD_FILING_BUDGET_S = 40
# How much of the card writer's captured output is read back. Bounded because
# the writer's own descendants can keep writing into these files after it exits.
CARD_WRITER_OUTPUT_TAIL = 64 * 1024
# How long the tree-kill is given to finish the direct child after taskkill.
CARD_WRITER_KILL_GRACE_S = 5


def _card_writer_env() -> dict:
    env = dict(os.environ)
    raw = (env.get("PA_ROUTE_FILING_TIMEOUT_S") or "").strip()
    if not (raw.isdigit() and 0 < int(raw) < CARD_FILING_BUDGET_S):
        env["PA_ROUTE_FILING_TIMEOUT_S"] = str(CARD_FILING_BUDGET_S)
    return env

def _configured_tz() -> timezone:
    # PA_TZ_OFFSET_MINUTES minutes east of UTC; default (and invalid-input
    # fallback) 0 = UTC. Same convention as the TS ist.ts helpers (WB-54).
    raw = os.environ.get("PA_TZ_OFFSET_MINUTES")
    if raw is None or raw == "":
        return timezone.utc
    try:
        return timezone(timedelta(minutes=int(raw)))
    except ValueError:
        return timezone.utc


LOCAL_TZ = _configured_tz()


def now_ist() -> datetime:
    return datetime.now(LOCAL_TZ)


def _state_path(cr_id: str) -> str:
    return os.path.join(STATE_DIR, f"{cr_id}.json")


def _load_state(cr_id: str) -> dict:
    path = _state_path(cr_id)
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        print(f"ERROR: no condition-resume state for id {cr_id}", file=sys.stderr)
        sys.exit(1)


def _save_state(state: dict) -> None:
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp_path = _state_path(state["id"]) + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
    os.replace(tmp_path, _state_path(state["id"]))


def _append_progress_event(task_id: str, tenant_id: str, payload: dict) -> None:
    """Append a task.progress event to the voice-inbox ledger.

    Shapes: sqlite3 with PRAGMA busy_timeout=3000 + journal_mode=WAL.
    Event-only INSERT: INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
    kind='task.progress', summary=NULL. ref_id = 's-<12 hex>' (house convention).
    ts = now UTC microsecond +00:00 (ledger convention).
    Never touches the tasks table. Missing/locked/failed ledger → WARNING + proceed.
    """
    import uuid
    import sqlite3

    pa_home = os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")
    ledger = os.path.join(pa_home, "voice-inbox", "ledger.sqlite")

    if not os.path.exists(ledger):
        print(f"WARNING: _append_progress_event: ledger missing ({ledger}), proceeding without ledger write", file=sys.stderr)
        return

    try:
        conn = sqlite3.connect(ledger, timeout=3)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 3000")
        conn.execute("PRAGMA journal_mode = WAL")
        has_tasks = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'"
        ).fetchone()
        if not has_tasks:
            conn.close()
            print("WARNING: _append_progress_event: tasks table missing, proceeding without ledger write", file=sys.stderr)
            return
        ref_id = "s-" + uuid.uuid4().hex[:12]
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "+00:00"
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts) "
            "VALUES (?, ?, ?, 'task.progress', NULL, ?, ?)",
            (tenant_id, task_id, ref_id, json.dumps(payload), ts),
        )
        conn.commit()
        conn.close()
    except Exception as e:
        print(f"WARNING: _append_progress_event failed ({e}), proceeding without ledger write", file=sys.stderr)


def _truncate(value: str, cap: int) -> str:
    """Clamp to `cap` chars on a word boundary with a trailing ellipsis
    (the task_telemetry tail rule)."""
    if len(value) <= cap:
        return value
    return re.sub(r"\s+\S*$", "", value[:cap - 1]) + "…"


def _humanize_time(iso: str) -> str:
    """Render an ISO timestamp as a readable string in the configured local
    timezone (numeric-offset suffix, never a locale label)."""
    try:
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=LOCAL_TZ)
        else:
            dt = dt.astimezone(LOCAL_TZ)
        hour = dt.hour % 12 or 12
        total = int((dt.utcoffset() or timedelta(0)).total_seconds() // 60)
        sign = "+" if total >= 0 else "-"
        a = abs(total)
        suffix = f"{sign}{a // 60:02d}:{a % 60:02d}"
        return f"{hour}:{dt.minute:02d} {dt.strftime('%p')} {suffix}, {dt.strftime('%d %b %Y')}"
    except Exception:
        return iso


TENANT_ID_RE = re.compile(r"^t-[A-Za-z0-9][A-Za-z0-9_-]{0,62}$")


def _operator_id_via_chain() -> str:
    """The operator principal id from PA_OPERATOR_USER_ID, else from
    secrets.env under PA_HOME. This is _resolve_tenant's exact env→secrets.env
    chain, extracted so the member-tenant discriminator (`_member_tenant_filter`,
    WP-8 member-tenant-leak wave 2026-11-18) reuses the SAME parser — never a
    second one."""
    operator_id = (os.environ.get("PA_OPERATOR_USER_ID") or "").strip()
    if not operator_id:
        try:
            with open(os.path.join(pa_home, "secrets.env"), encoding="utf-8") as fh:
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
    return operator_id


def _resolve_tenant(conn) -> str:
    """Resolve the tenant this marker belongs to (A-D13's pinned order),
    then verify the id exists in the tenants table — _fail loud otherwise."""
    import sqlite3
    tenant_id = (os.environ.get("PA_VOICE_INBOX_TENANT") or "").strip()
    if not tenant_id:
        operator_id = _operator_id_via_chain()
        if operator_id:
            tenant_id = f"t-{operator_id}"
    if not tenant_id:
        # Member-tenant fence (2026-11-24): the table fallback names the ONE
        # operator-role tenant, never "the only row" - an arm must not land in
        # a member's account. No role column cannot prove a role: fails closed.
        try:
            rows = conn.execute("SELECT tenant_id FROM tenants WHERE role = 'operator'").fetchall()
        except sqlite3.OperationalError:
            rows = []
        if len(rows) == 1:
            r = rows[0]
            tenant_id = r["tenant_id"] if hasattr(r, "keys") else r[0]
        elif (os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip() == "member":
            _member_refuse()
        else:
            _fail("cannot resolve the voice-inbox tenant: set "
                  "PA_VOICE_INBOX_TENANT or PA_OPERATOR_USER_ID (the tenants "
                  f"table holds {len(rows)} operator-role rows, not exactly one)")
    if not TENANT_ID_RE.match(tenant_id):
        _fail(f"resolved tenant id {tenant_id!r} is malformed — expected t-<principal id> "
              "(PA_VOICE_INBOX_TENANT / PA_OPERATOR_USER_ID)")
    exists = conn.execute("SELECT 1 FROM tenants WHERE tenant_id = ?", (tenant_id,)).fetchone()
    if exists is None:
        _fail(f"tenant {tenant_id} has no row in the tenants table — the "
              "resolved id must name an existing voice-inbox tenant")
    return tenant_id


def _member_tenant_filter() -> "str | None":
    """WP-8 (member-tenant-leak wave, 2026-11-18): the tenant this process may
    see arms for, when PA_VOICE_INBOX_TENANT names a NON-operator tenant.
    None — meaning byte-identical pre-fence behavior — when the env is absent
    or names the operator's own tenant ('t-' + PA_OPERATOR_USER_ID via
    _resolve_tenant's chain). Untagged arms are operator-owned and hidden
    under a member filter."""
    tenant_id = (os.environ.get("PA_VOICE_INBOX_TENANT") or "").strip()
    if not tenant_id:
        return None
    operator_id = _operator_id_via_chain()
    if operator_id and tenant_id == f"t-{operator_id}":
        return None
    return tenant_id


def _member_scope() -> "str | None":
    """Escalation fence (cli-deny verifier, 2026-11-23): the member tenant a
    member-context process is bound to, or None in operator context.

    An arm's condition/action text is rendered by `check` to whichever worker
    the fired turn reaches, and that turn runs in the tenant owning the target
    conversation — so a member arm that lands in the operator's tenant makes
    the operator's worker run member-authored text. Under the member role
    (PA_WORKER_TENANT_ROLE=member) a blanked or operator-naming tenant would
    fall through to the operator (_resolve_tenant's chain): refuse instead."""
    tenant = _member_tenant_filter()
    if tenant is None and (os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip() == "member":
        _member_refuse()
    return tenant


def _load_scoped_state(cr_id: str, render: bool = False) -> dict:
    """_load_state bound to the caller's tenant. A member sees only arms
    stamped with its own tenant (any other id reads exactly like a missing
    one, so there is no existence oracle). With render=True (`check`, the
    only verb that hands the arm's text to a worker as instructions) operator
    context refuses a MEMBER-stamped arm: that text was authored by a member
    and must never drive an operator turn. Operator rearm/resolve of a member
    arm stay open (housekeeping; a rearm fires back into the member's own
    conversation)."""
    member_tenant = _member_scope()
    if member_tenant is not None:
        # A member's missing, malformed and foreign ids all read as the SAME
        # one plain refusal: no existence oracle, no id echo, no traceback.
        state = None
        if re.fullmatch(r"cr-[0-9a-f]{8}", cr_id or ""):
            try:
                with open(_state_path(cr_id), "r", encoding="utf-8") as f:
                    state = json.load(f)
            except (OSError, ValueError):
                state = None
        if not isinstance(state, dict) or state.get("tenant") != member_tenant:
            _member_refuse()
        return state
    state = _load_state(cr_id)
    owner = state.get("tenant")
    if render and member_tenant is None and owner:
        print(f"ERROR: condition-resume {cr_id} was armed by another account ({owner}) "
              "and is not run in this context", file=sys.stderr)
        sys.exit(1)
    return state


def _try_resolve_root_and_tenant(conversation_id, new_card=False, fail_on_missing_row=True):
    """Resolve (root_task_id, tenant_id) for a conversation target.

    Returns (root_task_id, tenant_id, ok). ok=False means skip the marker.
    For --conversation-id with an unknown conversation, calls _fail (exit 1)
    when fail_on_missing_row is True.
    """
    ledger = os.path.join(pa_home, "voice-inbox", "ledger.sqlite")
    if not os.path.exists(ledger):
        print("WARNING: ledger missing, marker will be skipped", file=sys.stderr)
        return None, None, False
    import sqlite3
    conn = None
    try:
        conn = sqlite3.connect(ledger, timeout=3)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 3000")
        conn.execute("PRAGMA journal_mode = WAL")
        has_tasks = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'"
        ).fetchone()
        if not has_tasks:
            print("WARNING: tasks table missing, marker will be skipped", file=sys.stderr)
            return None, None, False
        try:
            tenant_id = _resolve_tenant(conn)
        except SystemExit:
            print("WARNING: tenant resolution failed, marker will be skipped", file=sys.stderr)
            return None, None, False
        if new_card:
            return conversation_id, tenant_id, True
        row = conn.execute(
            "SELECT conversation_id FROM tasks WHERE task_id = ? AND tenant_id = ?",
            (conversation_id, tenant_id),
        ).fetchone()
        if row is None:
            if fail_on_missing_row:
                conn.close()
                conn = None
                if _is_member_context():
                    _member_refuse()
                _fail(f"no voice-inbox conversation {conversation_id}")
            print(f"WARNING: no voice-inbox conversation {conversation_id}, marker will be skipped", file=sys.stderr)
            return None, None, False
        root_task_id = row["conversation_id"]
        if not root_task_id:
            root_task_id = conversation_id
        return root_task_id, tenant_id, True
    except SystemExit:
        raise
    except Exception as e:
        print(f"WARNING: root resolution failed ({e}), marker will be skipped", file=sys.stderr)
        return None, None, False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _resume_prompt(cr_id: str, label: str | None = None) -> str:
    display_label = label if label else "Scheduled follow-up"
    return (
        f"Automatic follow-up [{cr_id}]: {display_label}. It resumes on its own once its "
        f'waiting condition is met. If you are the resumed worker, run: python "{SCRIPT_PATH}" '
        f"check --id {cr_id} and follow the printed instructions."
    )


def _is_conversation_id(value: str) -> bool:
    # fullmatch, not match: `re.match(r"^vi-[0-9a-f]{12}$", "vi-…\n")` ACCEPTS a
    # trailing newline in Python, while the fire-time TypeScript mirror
    # (oauth.ts's /^vi-[0-9a-f]{12}$/) rejects it — the row would be minted and
    # then dropped at fire time. Refusing at arm time keeps the two in step.
    return re.fullmatch(VOICE_INBOX_CONVERSATION_ID_RE, value or "") is not None


def _notice_target() -> tuple:
    """The (chat_id, thread_id) a voice-inbox row carries in the reminder
    store. Inert for routing (see the module docstring) — it only has to be
    non-empty so `process_reminders.py` queues the resume payload."""
    raw = (os.environ.get("PA_CONDITION_RESUME_NOTICE_CHAT") or NOTICE_CHAT_DEFAULT).strip()
    if not raw:
        return NOTICE_CHAT_DEFAULT, None
    chat, sep, thread = raw.partition("_")
    if sep and thread.isdigit():
        return chat, int(thread)
    return raw, None


def _fail(message: str) -> None:
    print(f"ERROR: {message}", file=sys.stderr)
    sys.exit(1)


# Member-facing refusal: read by the member's AI worker, which then answers
# the person. One plain sentence; never echoes an id, path, env-var name or
# internal vocabulary (the refused detail is deliberately NOT printed).
MEMBER_REFUSAL = (
    "That isn't available from this account, so tell the person plainly what "
    "you can't do here, offer what you can, and don't try another way."
)


def _is_member_context() -> bool:
    return ((os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip() == "member"
            or _member_tenant_filter() is not None)


def _member_refuse() -> None:
    print(MEMBER_REFUSAL, file=sys.stderr)
    sys.exit(1)


# Member ancestry fence (2026-11-23): the env-based member checks above bind
# only while the caller still carries PA_WORKER_TENANT_ROLE; a command line
# could strip it. The backstop is process ancestry: pa records every worker
# dispatch in <PA_HOME>/worker-pids/<pid>.json (pid = worker wrapper,
# descendants = live tree refreshed each ~30 s heartbeat), stamped with
# tenantRole/tenantId from the spawn env. A caller whose parent chain reaches
# a member entry is a member process whatever its env says. Entries written
# before the stamp shipped carry no tenantRole, so they never match.
#
# The walk reads the process table in-process (Windows: ctypes Toolhelp32 +
# GetProcessTimes; never a PATH-resolved helper, which a stripped PATH turns
# into a walk error) and trusts a link only when creation times are coherent:
# Windows never updates ParentProcessId, so a dead parent's pid can be reused
# by an unrelated process (the AI-328 stale-PPID class). A parent created
# after its child, or a tracked pid whose process was created after the entry
# was last written, is a recycled pid - never a member ancestor, so an
# operator process is never bound by one. The entry's own pid (the wrapper)
# must also have been created within seconds of its startedAt, and a hit on a
# bare `descendants` pid (a list built from the same stale ParentProcessId, so
# it can hold phantoms such as the executor's other live children) counts only
# if the chain above it reaches the wrapper or ends at a dead parent: see
# _member_ancestor_entry. A false bind breaks an OPERATOR's own reminders, so
# every doubt resolves to "not bound".
#
# Residual (not provable by ancestry): a process launched through an
# intermediate that exits before the next heartbeat records it, or through a
# system broker, has no live chain back to the worker. Measured 2026-11-23,
# each escaping: PowerShell Start-Process, cmd `start /b`, WMI
# Win32_Process.Create, and Git Bash msys exec (`env X=1 python ...`,
# `bash -c "exec python ..."` - the forked Windows process is replaced, so
# the chain ends at a dead pid two hops up). The env checks (hook-enforced
# for claude workers) stay the primary binding; ancestry is a backstop.
_ANCESTRY_SLACK_MS = 2000
# Windows never updates ParentProcessId, so a link there is trusted only on
# coherent creation times; POSIX reparents orphans (module constant so a test
# can drive the other branch).
_ANCESTRY_STRICT = os.name == "nt"
# Without creation times (a POSIX ps lacking etimes) an entry is trusted only
# while its executor still refreshes it (~30 s heartbeat): a long-stale file
# names pids that may long since belong to other processes.
_ANCESTRY_STALE_ENTRY_MS = 300_000
_FILETIME_EPOCH_OFFSET = 116444736000000000


def _parse_iso_ms(value) -> "int | None":
    try:
        return int(datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _member_worker_entries() -> list:
    """worker-pids entries stamped tenantRole == member, each annotated with
    its tracked pid set and the file's last-write time. [] when none."""
    out = []
    d = os.path.join(pa_home, "worker-pids")
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for name in names:
        if not name.endswith(".json"):
            continue
        path = os.path.join(d, name)
        try:
            with open(path, "r", encoding="utf-8") as f:
                entry = json.load(f)
            recorded_ms = int(os.stat(path).st_mtime * 1000)
        except (OSError, ValueError):
            continue
        if not isinstance(entry, dict) or entry.get("tenantRole") != "member":
            continue
        raw = [entry.get("pid")]
        if isinstance(entry.get("descendants"), list):
            raw += entry["descendants"]
        tracked = {p for p in raw if isinstance(p, int) and not isinstance(p, bool) and p > 0}
        if not tracked:
            continue
        out.append({"entry": entry, "tracked": tracked, "recorded_ms": recorded_ms,
                    "started_ms": _parse_iso_ms(entry.get("startedAt"))})
    return out


def _win_process_table() -> dict:
    import ctypes
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                    ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", wintypes.DWORD), ("szExeFile", ctypes.c_wchar * 260)]

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    k32.Process32FirstW.restype = wintypes.BOOL
    k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    k32.Process32NextW.restype = wintypes.BOOL
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    k32.GetProcessTimes.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL

    snap = k32.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    if not snap or snap == ctypes.c_void_p(-1).value:
        raise RuntimeError("process snapshot failed")
    parents = {}
    try:
        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = k32.Process32FirstW(snap, ctypes.byref(pe))
        while ok:
            parents[int(pe.th32ProcessID)] = int(pe.th32ParentProcessID)
            ok = k32.Process32NextW(snap, ctypes.byref(pe))
    finally:
        k32.CloseHandle(snap)
    table = {}
    times = [wintypes.FILETIME() for _ in range(4)]
    for pid, ppid in parents.items():
        created = None
        h = k32.OpenProcess(0x1000, False, pid) if pid > 0 else None  # QUERY_LIMITED_INFORMATION
        if h:
            try:
                if k32.GetProcessTimes(h, *(ctypes.byref(t) for t in times)):
                    ft = (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime
                    if ft > _FILETIME_EPOCH_OFFSET:
                        created = (ft - _FILETIME_EPOCH_OFFSET) // 10000
            finally:
                k32.CloseHandle(h)
        table[pid] = (ppid, created)
    return table


def _posix_process_table() -> dict:
    ps = next((p for p in ("/bin/ps", "/usr/bin/ps") if os.path.exists(p)), "ps")
    now_ms = int(time.time() * 1000)
    res = subprocess.run([ps, "-A", "-o", "pid=,ppid=,etimes="], capture_output=True, text=True, timeout=30)
    with_age = res.returncode == 0
    if not with_age:  # a ps without etimes (macOS): no creation times, no verdict
        res = subprocess.run([ps, "-A", "-o", "pid=,ppid="], capture_output=True, text=True, timeout=30)
        if res.returncode != 0:
            raise RuntimeError("process table query failed")
    table = {}
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) < 2 or not (parts[0].isdigit() and parts[1].isdigit()):
            continue
        created = None
        if with_age and len(parts) >= 3 and parts[2].isdigit():
            created = now_ms - int(parts[2]) * 1000
        table[int(parts[0])] = (int(parts[1]), created)
    return table


def _process_table() -> dict:
    """{pid: (parent pid, creation epoch-ms or None)} from ONE in-process read."""
    table = _win_process_table() if os.name == "nt" else _posix_process_table()
    if not table:
        raise RuntimeError("empty process table")
    return table


def _creation_fits(created, rec: dict, strict: bool, wrapper: bool = False) -> bool:
    """A tracked pid is the recorded process only if it existed when the entry
    was last written and did not predate the dispatch. The entry's OWN pid (the
    wrapper) is held tighter: it is created right before startedAt is stamped,
    so a process that merely reuses its pid minutes later - while the executor
    keeps refreshing the file - is not it."""
    if created is None:
        if strict:
            return False
        return time.time() * 1000 - rec["recorded_ms"] <= _ANCESTRY_STALE_ENTRY_MS
    if created > rec["recorded_ms"] + _ANCESTRY_SLACK_MS:
        return False
    started = rec["started_ms"]
    if started is None:
        return True
    if wrapper and created > started + _ANCESTRY_SLACK_MS:
        return False
    return created >= started - 5000


def _coherent_chain(table: dict, strict: bool) -> "tuple[list, str]":
    """This process's ancestor chain [(pid, created), ...] (self first) while
    every link is coherent, and why it ended: 'dead' (the parent pid is not in
    the table), 'incoherent' (the parent pid exists but is a recycled pid, or a
    creation time is unreadable on Windows), or 'root'/'cycle'."""
    chain, pid, seen = [], os.getpid(), set()
    while pid > 0 and pid not in seen and pid in table:
        seen.add(pid)
        ppid, created = table[pid]
        chain.append((pid, created))
        parent = table.get(ppid)
        if parent is None:
            return chain, "dead"
        parent_created = parent[1]
        if created is None or parent_created is None:
            if strict:
                return chain, "incoherent"
        elif parent_created > created + _ANCESTRY_SLACK_MS:
            return chain, "incoherent"
        pid = ppid
    return chain, ("cycle" if pid in seen else "root")


def _member_ancestor_entry():
    """The member worker-pids entry this process descends from, or None.
    Raises when the walk itself cannot run (caller decides fail-open/closed).
    No depth cap: the seen set ends a cycle, a dead or recycled parent ends the
    chain.

    Windows: the entry's `descendants` list comes from a BFS over a
    ParentProcessId that is never updated, so it can hold PHANTOMS (the
    2026-11-11 dispatch-self-adoption class: the executor's own live children,
    operator workers, pulled in through a recycled parent pid; the executor's
    pid alone is filtered). A hit on a bare descendant is therefore trusted
    only if the chain above it either reaches the entry's own wrapper pid or
    ends at a DEAD parent (a genuine orphan: the wrapper died with its
    spawner). Any live, untracked ancestor, or a recycled (incoherent) parent
    pid, in between means the hit was a phantom. The cost: an orphan whose
    wrapper pid was reused is left to the env checks. POSIX reparents, so a
    descendant hit stands as is."""
    records = _member_worker_entries()
    if not records:
        return None
    table = _process_table()
    strict = _ANCESTRY_STRICT
    chain, end = _coherent_chain(table, strict)
    for rec in records:
        wrapper_pid = rec["entry"].get("pid")
        for i, (pid, created) in enumerate(chain):
            if pid not in rec["tracked"]:
                continue
            is_wrapper = pid == wrapper_pid
            if not _creation_fits(created, rec, strict, wrapper=is_wrapper):
                continue
            if is_wrapper or not strict:
                return rec["entry"]
            for above, above_created in chain[i + 1:]:
                if above == wrapper_pid:
                    if _creation_fits(above_created, rec, strict, wrapper=True):
                        return rec["entry"]
                    break  # the wrapper's pid, but not the wrapper: reused
                if above not in rec["tracked"]:
                    break  # a live untracked ancestor: the hit was a phantom
            else:
                if end == "dead":
                    return rec["entry"]
    return None


def _apply_member_ancestry(new_card: bool = False) -> None:
    """Bind this process to the member tenant it descends from. No member
    ancestor -> unchanged. A walk error refuses only in a member-armed
    context (env says member); an unarmed caller with no provable ancestry
    keeps today's behavior."""
    try:
        entry = _member_ancestor_entry()
    except Exception:
        if _is_member_context():
            _member_refuse()
        return
    if entry is None:
        return
    tenant = str(entry.get("tenantId") or "").strip()
    if not tenant or new_card:
        _member_refuse()
    os.environ["PA_WORKER_TENANT_ROLE"] = "member"
    os.environ["PA_VOICE_INBOX_TENANT"] = tenant


# ---------------------------------------------------------------------------
# WP-J build-tier deferral policy (2026-11-05, operator directive —
# plans/2026-11-05-uniform-lane-lines-briefs/WP-J-build-tier-deferral-policy.md)
#
# On a build-tier serving turn (router tier rich_toolchain / deep_reasoning),
# a pure relative-timer deferral ("check in ~1 hour") is REFUSED at this
# arming seam; external callbacks (claim-based waits, credential waits,
# observable external state) and business-time schedules (an absolute instant
# via --due-at-iso, a named schedule) stay allowed. Classification is
# DETERMINISTIC REGEX-SHAPE, never an LLM. An ambiguous shape FAILS OPEN but
# logs one rules-violations.jsonl row for the weekly digest. Interactive/
# orchestrator arms (no worker-turn provenance env) and every non-build tier
# are untouched.
#
# The three pattern lists are the byte-equal python twin of
# pa/src/lib/build-tier-deferral.ts — the pin test
# projects/reminders/tests/test_condition_resume.py json-parses the extracted
# TS array and compares. Edit BOTH together, never one.
# ---------------------------------------------------------------------------

BUILD_TIER_TIERS = ("rich_toolchain", "deep_reasoning")

BUILD_TIER_DEFERRAL_REFUSAL = (
    "pure-timer deferral refused on a build-tier turn. Build work must stream "
    "in its turn — bind the lane instead of deferring on a timer. Use a "
    "claim-based or business-time condition if one truly exists."
)

EXTERNAL_SIGNAL_RES = (
    "\\b(?:claims?|reservations?|holders?|locks?|leases?)\\b",
    "\\b(?:pid|session|processes?|worker|lane|dispatch)\\b",
    "\\b(?:credentials?|login|sign-?in|signin|tokens?|oauth|auth|passwords?|passcodes?|otp)\\b",
    "\\b(?:providers?|endpoints?|apis?|urls?|jobs?|services?|servers?|remote|deploys?|pipeline|workflow|github|quota|rate-?limits?|reset|release|build|download|upload)\\b",
    "\\b(?:watchdog|daemons?|cron|scheduler|background (?:job|task|run)|another (?:process|session|agent))\\b",
    "\\b(?:cr|w|vi|tt|s|tk)-[0-9a-f]{4,}\\b",
    "\\bpr\\s?#?\\d+\\b",
    "\\b(?:issue|bug)\\s?#?\\d+\\b",
    "[A-Za-z]:[\\\\/]",
    "\\b[\\w./\\\\-]+\\.(?:log|json|jsonl|md|ts|js|mjs|py|txt|sqlite|yaml|yml|csv|lock)\\b",
)

BUSINESS_TIME_RES = (
    "\\d{4}-\\d{2}-\\d{2}",
    "\\b\\d{1,2}:\\d{2}\\b",
    "\\b\\d{1,2}\\s*(?:am|pm)\\b",
    "\\b(?:nightly|daily|weekly|tonight|deadlines?|cron|schedule[ds]?|end of day|eod)\\b",
    "\\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b",
)

PURE_TIMER_RES = (
    "\\bin\\s+(?:about\\s+|around\\s+|roughly\\s+|~)?\\d+\\s*(?:to\\s+\\d+\\s*)?(?:minutes?|mins?|hours?|hrs?)\\b",
    "\\bin\\s+(?:an\\s+hour|half\\s+an\\s+hour|a\\s+couple\\s+of\\s+hours)\\b",
    "\\bin\\s+a\\s+(?:bit|while|moment|few\\s+minutes|few\\s+hours|little\\s+while)\\b",
    "\\bcheck\\s+(?:back|again|in)\\b",
    "\\b(?:look|check|come|get|reach|follow\\s+up)\\s+(?:back\\s+|again\\s+)?later\\b",
    "\\bagain\\s+later\\b",
    "\\btry\\s+again\\b",
    "\\b(?:re-?check|re-?visit|re-?try)\\s+(?:it\\s+|this\\s+)?later\\b",
    "\\bafter\\s+a\\s+while\\b",
    "\\ba\\s+bit\\s+later\\b",
    "\\bshortly\\b",
)

_DEFERRAL_RULE_VIOLATIONS_FILE = "rules-violations.jsonl"


def _res_any(patterns, text):
    for src in patterns:
        try:
            if re.search(src, text, re.IGNORECASE):
                return True
        except re.error:
            continue  # a corrupt pattern must never throw out of an arm
    return False


def classify_deferral_shape(text):
    """Deterministic shape classification (WP-J contract §3): external
    evidence first, then a business-time schedule, then a pure-timer phrase;
    anything else is ambiguous (fail-open + one violations row)."""
    t = str(text or "")
    if _res_any(EXTERNAL_SIGNAL_RES, t):
        return "external"
    if _res_any(BUSINESS_TIME_RES, t):
        return "business-time"
    if _res_any(PURE_TIMER_RES, t):
        return "pure-timer"
    return "ambiguous"


def _serving_turn_build_tier():
    """The serving turn's router tier when THIS process is a build-tier worker
    turn, else None. Worker-turn context = PA_WORKER_CLI (worker provenance,
    stamped by every dispatch seam); the tier = PA_ROUTING_TIER (the PA
    routing env bag). Both absent on interactive/orchestrator arms, and an
    absent/unknown tier fails open — the policy never touches them."""
    if not (os.environ.get("PA_WORKER_CLI") or "").strip():
        return None
    tier = (os.environ.get("PA_ROUTING_TIER") or "").strip()
    return tier if tier in BUILD_TIER_TIERS else None


# F2 (2026-11-05 wave recheck): the ambiguous-deferral excerpt lands in
# rules-violations.jsonl — operator-facing egress (the weekly digest reads it).
# The TS twin (pa/src/lib/build-tier-deferral.ts logAmbiguousDeferral) passes the
# excerpt through redactSecrets (pa/src/lib/redact.ts) before writing; this
# python twin applies the SAME masking: literal secret values from
# secrets.env (>= 8 chars, longest first, <redacted:NAME>), stored auth token
# files (~/.pa/auth/*.json except standing.json, ~/.pa/google-token.json), and
# the generic token shapes. Loaded lazily once per process; any read failure
# degrades to no literal patterns (the shape patterns still apply) — redaction
# never blocks the arm. Same accepted shape as pa/scripts/decisions.py's
# literal-secrets redaction, extended to the TS twin's full mask.
_GENERIC_SECRET_RES = [
    (r"\bsk-[A-Za-z0-9_-]{16,}\b", "token"),
    (r"\bxox[baprs]-[A-Za-z0-9_-]{10,}\b", "token"),
    (r"\bAIza[0-9A-Za-z_-]{20,}\b", "token"),
    (r"\bgh[pousr]_[A-Za-z0-9]{20,}\b", "token"),
    (r"\bBearer [A-Za-z0-9._-]{20,}\b", "token"),
]
_SECRET_PATTERNS = None  # [(value, name)] longest-first; resolved at first use


def _add_json_leaves_to_secret_patterns(path, name, patterns):
    """String leaves (>= 8 chars) of one stored token file become literal
    patterns; unreadable/torn JSON is skipped, never fatal (redact.ts's
    degrade-silently contract)."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            parsed = json.load(fh)
    except (OSError, ValueError):
        return

    def _walk(v):
        if isinstance(v, str):
            if len(v) >= 8:
                patterns.append((v, name))
        elif isinstance(v, list):
            for item in v:
                _walk(item)
        elif isinstance(v, dict):
            for item in v.values():
                _walk(item)

    _walk(parsed)


def _load_secret_patterns():
    global _SECRET_PATTERNS
    if _SECRET_PATTERNS is not None:
        return _SECRET_PATTERNS
    patterns = []
    try:
        with open(os.path.join(pa_home, "secrets.env"), "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key, value = key.strip(), value.strip()
                if (value.startswith('"') and value.endswith('"')) or (
                    value.startswith("'") and value.endswith("'")
                ):
                    value = value[1:-1]
                if len(value) >= 8:
                    patterns.append((value, key))
    except OSError:
        pass
    auth_dir = os.path.join(pa_home, "auth")
    try:
        for entry in sorted(os.listdir(auth_dir)):
            if not entry.endswith(".json") or entry == "standing.json":
                continue
            full = os.path.join(auth_dir, entry)
            if os.path.isfile(full):
                _add_json_leaves_to_secret_patterns(full, f"auth:{entry[:-5]}", patterns)
    except OSError:
        pass
    google_token = os.path.join(pa_home, "google-token.json")
    if os.path.isfile(google_token):
        _add_json_leaves_to_secret_patterns(google_token, "auth:google-token", patterns)
    patterns.sort(key=lambda p: -len(p[0]))
    _SECRET_PATTERNS = patterns
    return patterns


def _redact_secrets(text):
    """Mask literal secrets (longest first) then the generic token shapes —
    the redactString order in pa/src/lib/redact.ts."""
    out = text
    for value, name in _load_secret_patterns():
        if value in out:
            out = out.replace(value, f"<redacted:{name}>")
    for regex, name in _GENERIC_SECRET_RES:
        out = re.sub(regex, f"<redacted:{name}>", out)
    return out


def _log_ambiguous_deferral(seam, tier, text, chat_id=None, thread_id=None):
    """ONE rules-violations.jsonl row for an ambiguous deferral shape (the
    critic record shape). Log-only: never throws, never blocks the arm."""
    try:
        record = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "rule_id": "build-tier-deferral",
            "rule_key": "ambiguous-condition-shape",
            "check_kind": "ambiguous_deferral",
            "seam": seam,
            "tier": tier,
            "chat_id": chat_id,
            "thread_id": thread_id,
            # F2 (2026-11-05 wave recheck): masked exactly like the TS twin —
            # slice first, then redact (build-tier-deferral.ts's order).
            "excerpt": _redact_secrets(str(text or "")[:200]),
        }
        os.makedirs(pa_home, exist_ok=True)
        with open(os.path.join(pa_home, _DEFERRAL_RULE_VIOLATIONS_FILE), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(record) + "\n")
    except OSError:
        pass


def _check_build_tier_deferral(args):
    """The arm-time gate (WP-J contract §1/§4). Returns the serving tier when
    the policy applied; refuses (exit 1, plain guidance) a pure-timer
    condition and flags an ambiguous one. Runs BEFORE any state, reminder or
    card exists, so a refusal leaves nothing behind. An explicit --due-at-iso
    is an absolute instant — a business-time schedule by construction — and
    bypasses the shape check."""
    # Members have no build lane to bind, so the policy never applies to them.
    if (os.environ.get("PA_WORKER_TENANT_ROLE") or "").strip() == "member":
        return None
    tier = _serving_turn_build_tier()
    if tier is None or args.due_at_iso:
        return None
    shape = classify_deferral_shape(args.condition)
    if shape == "pure-timer":
        _fail(f"{BUILD_TIER_DEFERRAL_REFUSAL} (tier={tier})")
    if shape == "ambiguous":
        _log_ambiguous_deferral("condition_resume", tier, args.condition)
    return tier


def _composed_long_body(args: argparse.Namespace) -> str:
    """The card body derived from the condition and action when the caller did
    not pass --long-file. Paragraph-separated on purpose: task_complete.py's
    flat-prose guard refuses any body over 300 characters with no markdown
    structure, and a realistically-sized condition+action always exceeds that —
    blank-line paragraphing is the one structure the guard accepts at any
    length (2026-10-03 defect: the body was one flat block, so `--new-card`
    without --long-file could never succeed)."""
    return (
        f"Condition-gated resume: {args.label}.\n\n"
        f"Pending check - condition: {args.condition}.\n\n"
        f"Once met, the action is: {args.action}.\n\n"
        "The result is delivered into this conversation when the check runs."
    )


def _read_capture(handle, limit: int = CARD_WRITER_OUTPUT_TAIL) -> str:
    """The LAST `limit` bytes the card writer wrote to one capture, decoded. A
    tail, not the whole file: only the writer's final stdout line (the ack) and
    its last stderr line (the error detail) are ever read, and a descendant can
    still be appending after the writer exited. Read through OUR OWN handle,
    never by reopening the path — on Windows the capture is delete-on-close and
    refuses a second opener outright."""
    try:
        handle.flush()
        size = handle.seek(0, os.SEEK_END)
        handle.seek(max(0, size - limit))
        return handle.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def _run_card_writer(argv: list) -> "subprocess.CompletedProcess":
    """Run the card writer with NO inherited pipe and a REAL bound on the wait.

    AI-409 (2026-10-08): `arm --new-card` minted the card and then never
    returned; a manual kill was needed. The cause is pipe INHERITANCE, not a
    slow writer: with `subprocess.run(capture_output=True)` the writer's stdout
    and stderr are pipes, and every process it starts inherits those write ends,
    so the parent's drain sees no EOF while any descendant lives — and the
    timeout path's post-kill drain carries no timeout of its own, so ONE
    lingering descendant turns a bounded spawn into an unbounded one. By then
    the card is already in the ledger, which is exactly the observed signature.
    The real writer spawns descendants on every `--create` (`pa ping`, and
    `pa route-filing` for a homeless card) and `pa` is an npm `.cmd` shim, so
    cmd.exe -> node.exe is the normal case, not an exotic one.

    So: stdin is /dev/null (no descendant inherits a reader nobody feeds),
    stdout/stderr are temp FILES (nothing a descendant can hold open), and the
    wait is bounded by CARD_WRITER_TIMEOUT_S with a whole-TREE kill first — by
    PID, never by image name — so a timeout leaves no descendants behind. The
    same mechanism is already proven in projects/voice-inbox/scripts/
    task_complete.py's `run_bounded`; this is a deliberate copy because that
    helper lives in the worker script this module only ever spawns.

    Raises subprocess.TimeoutExpired (a SubprocessError, so the caller's one
    refusal clause still covers it) and OSError from the spawn itself.
    """
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    out_path = err_path = None
    out_f = err_f = None
    try:
        out_path, out_f = _open_capture("condition-resume-card-out-")
        err_path, err_f = _open_capture("condition-resume-card-err-")
        proc = subprocess.Popen(
            [sys.executable, *argv],
            stdin=subprocess.DEVNULL,
            stdout=out_f,
            stderr=err_f,
            env=_card_writer_env(),
            creationflags=flags,
        )
        try:
            proc.wait(timeout=CARD_WRITER_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                try:
                    subprocess.run(
                        ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        timeout=10, check=False, creationflags=flags,
                    )
                except Exception:  # noqa: BLE001 — best effort; the kill below follows
                    pass
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=CARD_WRITER_KILL_GRACE_S)
            except subprocess.TimeoutExpired:
                pass
            raise
        # Read BEFORE the captures close: on Windows they are delete-on-close,
        # so the last handle to go takes the bytes with it.
        return subprocess.CompletedProcess(
            [sys.executable, *argv], proc.returncode,
            _read_capture(out_f), _read_capture(err_f),
        )
    finally:
        for handle in (out_f, err_f):
            if handle is not None:
                try:
                    handle.close()
                except OSError:
                    pass
        for path in (out_path, err_path):
            _unlink_capture(path)


# os.O_TEMPORARY is FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE in the
# Windows CRT: the capture file stays readable while ANY handle is open, then
# disappears with the last one. That is exactly what a capture whose handle is
# inherited by the card writer's descendants needs — an unlink cannot succeed
# while one of them holds the file, which is the very failure this module
# exists to survive, so litter would be the default outcome. Off Windows the
# flag is absent and an unlink succeeds with handles open anyway.
_CAPTURE_REOPEN_FLAGS = os.O_RDWR | getattr(os, "O_TEMPORARY", 0)


def _open_capture(prefix: str) -> tuple:
    """(path, read/write binary handle) for one bounded capture file."""
    fd, path = tempfile.mkstemp(prefix=prefix, suffix=".txt")
    if not hasattr(os, "O_TEMPORARY"):
        return path, os.fdopen(fd, "w+b")
    os.close(fd)
    return path, os.fdopen(os.open(path, _CAPTURE_REOPEN_FLAGS, 0o600), "w+b")


def _unlink_capture(path: str | None) -> None:
    """Best-effort removal of a capture path. Normally a no-op: on Windows
    delete-on-close has already taken the file, and off Windows the handle is
    ours alone. The retries cover the narrow window where a handle is still
    draining (taskkill's process tree takes a moment to die on Windows); the
    `condition-resume-card-` prefix keeps any survivor greppable."""
    if not path or not os.path.exists(path):
        return
    for attempt in range(5):
        try:
            os.remove(path)
            return
        except OSError:
            if attempt == 4:
                break
            time.sleep(0.1)


def _create_card(args: argparse.Namespace) -> str:
    """Mint the host card with the voice-inbox card writer and return its
    conversation id. Never raises: any failure (spawn, non-zero exit,
    unparseable or `ok:false` output, a non-`vi-` id) exits 1 with an ERROR
    line, so the caller can abort the arm state-free."""
    temp_path = None
    if args.long_file:
        long_argv = ["--long-file", args.long_file]
    else:
        # The composed body ALWAYS mints through a temp --long-file, never a
        # flat --long: the card writer's flat-prose guard refuses an unbroken
        # block over 300 chars, which the derived body routinely is (see
        # _composed_long_body). The temp file is removed once the spawn
        # returns, success or failure. Staging itself is the same clean
        # refusal as every other mint failure — an unwritable temp dir must
        # never traceback out of `arm` (2026-10-03 verifier).
        try:
            fd, temp_path = tempfile.mkstemp(
                prefix="condition-resume-long-", suffix=".md", text=True)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(_composed_long_body(args))
        except OSError as e:
            if temp_path:
                try:
                    os.remove(temp_path)
                except OSError:
                    pass
            _fail(f"could not stage the composed card body ({e})")
        long_argv = ["--long-file", temp_path]
    argv = [
        _voice_inbox_script("task_complete.py"),
        "--create",
        # Quiet-by-default (AI-430): an arm's host card is internal work — it
        # must never page the operator on success. A genuine needs-you ask
        # passes --no-quiet so the success page fires again.
        *(["--quiet"] if args.quiet else []),
        "--skill", args.skill or "condition-resume",
        "--title", args.title,
        "--short", args.short,
        *long_argv,
    ]
    try:
        try:
            proc = _run_card_writer(argv)
        except (OSError, subprocess.SubprocessError) as e:
            # SubprocessError covers TimeoutExpired — a hung card writer must be a
            # clean refusal, never an uncaught traceback out of `arm`.
            _fail(f"could not create the voice-inbox card ({e})")
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip().splitlines()
            tail = detail[-1] if detail else f"exit {proc.returncode}"
            _fail(f"voice-inbox card creation failed: {tail}")
        line = proc.stdout.strip().splitlines()[-1] if proc.stdout.strip() else ""
        try:
            ack = json.loads(line)
        except Exception:
            _fail("voice-inbox card creation printed no parseable result")
        if not isinstance(ack, dict) or ack.get("ok") is not True:
            _fail(f"voice-inbox card creation reported failure: {ack}")
        task_id = ack.get("task_id")
        if not isinstance(task_id, str) or not _is_conversation_id(task_id):
            _fail(f'voice-inbox card returned no "vi-<12 hex>" id: {task_id!r}')
        return task_id
    finally:
        if temp_path:
            try:
                os.remove(temp_path)
            except OSError:
                pass  # a leftover temp file must never mask the mint result


def _resolve_target(args: argparse.Namespace) -> tuple:
    """Decide the delivery target for `arm`. Returns
    `(conversation_id, chat_id, thread_id)`; exactly one of the two families is
    populated. Mutually exclusive by construction — a Telegram chat and a
    voice-inbox conversation are two different places for the fired turn to
    land, and picking both silently is the bug this refusal exists for."""
    if args.chat_id or args.thread_id is not None:
        _fail(
            "--chat-id/--thread-id (Telegram topic resume) are retired: pass "
            "--conversation-id vi-<12 hex> to resume an app conversation, or "
            "--new-card to mint one"
        )
    vi_flags = [name for name, given in (
        ("--conversation-id", args.conversation_id),
        ("--new-card", args.new_card),
    ) if given]

    if not vi_flags:
        _fail("no delivery target: pass --conversation-id vi-<12 hex> or --new-card")
    if len(vi_flags) == 2:
        _fail(f"{' and '.join(vi_flags)} are mutually exclusive - pick one voice-inbox target")

    if args.conversation_id is not None:
        if not _is_conversation_id(args.conversation_id):
            _fail(
                f'--conversation-id must match "vi-<12 hex>": '
                f"{args.conversation_id!r}"
            )
        # SAME notice chat as --new-card: a voice-inbox row still needs a
        # non-empty chat_id or process_reminders.py skips it before it can
        # queue the resume payload, so an existing-conversation target would
        # arm a reminder that never fires.
        return args.conversation_id, *_notice_target()

    if args.new_card:
        missing = [f for f, v in (("--title", args.title), ("--short", args.short)) if not v]
        if missing:
            _fail(f"--new-card requires {' and '.join(missing)}")
        if len(args.title) > CARD_TITLE_MAX:
            _fail(f"--new-card --title must be at most {CARD_TITLE_MAX} characters")
        if args.skill and not re.fullmatch(CARD_SKILL_RE, args.skill):
            _fail("--new-card --skill must match ^[a-z0-9][a-z0-9-]{0,63}$")
        if args.long_file and not os.path.isfile(args.long_file):
            _fail(f"--new-card --long-file does not exist: {args.long_file}")
        return _create_card(args), *_notice_target()

    return None, args.chat_id, args.thread_id


# WP-L readable triggers (2026-11-06): the fired machine turn's user-readable
# trigger. Stored on the arm state at arm time; every rearm mints the SAME
# value. Never the raw prompt — the machine prompt stays the worker-facing
# request text, and this is the human half the PWA renders.
TRIGGER_MAX_CHARS = 300
# cr-/vi-/tt-/w-/s-/tk-<hex> id tokens never reach a human sentence.
_TRIGGER_ID_TOKEN_RE = re.compile(r"\b(?:cr|vi|tt|w|s|tk)-[0-9a-f]{4,}\b", re.IGNORECASE)


def _sanitize_trigger_line(raw) -> str:
    """One display line, <=300 chars, word-boundary ellipsis. Byte-twin of
    create_conversation_task.py's sanitize_trigger_summary — the resume_action
    validator (add_reminder.py) enforces the same cap at mint time."""
    text = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not text:
        return ""
    if len(text) <= TRIGGER_MAX_CHARS:
        return text
    return re.sub(r"\s+\S*$", "", text[: TRIGGER_MAX_CHARS - 1]) + "…"


def _strip_command_prefix(text: str) -> str:
    """WP-L recheck F2 (2026-11-06): a leading '/' is refused at MINT time
    (add_reminder: trigger_summary must not start with "/") and cmd_arm
    mints its first reminder at ARM time — a slash-leading --title/--short
    passed through verbatim wedged the arm and lost the follow-up. A
    slash-leading title is a shell-command habit, not display content:
    strip the leading run of slashes/whitespace; what remains empty sends
    the source to the next candidate. A slash inside the text is content
    and untouched."""
    return re.sub(r"^[\s/]+", "", text)


def derive_trigger_summary(title, short, label) -> str:
    """--title wins, then --short, else the humanized label:
    'Automatic follow-up - <label>' with id tokens stripped and [-_] runs
    turned into spaces. An all-id-token label degrades to the bare fallback
    sentence rather than trailing with an empty label. Every candidate is
    stripped of a leading '/' command prefix (WP-L recheck F2) — the mint
    validator refuses one, and the arm must be safe by construction."""
    for source in (title, short):
        text = _strip_command_prefix(_sanitize_trigger_line(source))
        if text:
            return text
    # Strip id tokens BEFORE the [-_]->space pass, or "vi-<hex>" becomes
    # "vi <hex>" and no longer matches the token shape.
    humanized = re.sub(r"[-_]+", " ", _TRIGGER_ID_TOKEN_RE.sub(" ", str(label or "")))
    humanized = re.sub(r"\s+", " ", humanized).strip()
    if not humanized:
        return "Automatic follow-up"
    return _sanitize_trigger_line(f"Automatic follow-up - {humanized}")


def _mint_reminder(state: dict, due_at_iso: str):
    message = f"Condition-gated resume [{state['label']}]: attempt {state['attempt']}/{state['max_attempts']}"
    if state.get("conversation_id"):
        # The fired turn lands in the app conversation, not a topic. Minted
        # with requires_user_decision=False (the --no-keyboard flag) because
        # the resume itself is system work; a genuine decision is asked as a
        # question card in that conversation, which `check` instructs.
        resume_action = {
            "type": "voice_inbox_resume",
            "conversation_id": state["conversation_id"],
            "prompt": _resume_prompt(state["id"], state.get("label")),
        }
        # WP-L readable triggers (2026-11-06): the fired machine turn carries
        # the arm's user-readable trigger (derived at arm time and stored on
        # the state, so every rearm reuses the SAME value). The raw prompt is
        # never the trigger — the worker-facing request text stays the machine
        # half; this key is the human half the PWA renders.
        if state.get("trigger_summary"):
            resume_action["trigger_summary"] = state["trigger_summary"]
        # cr-cancel fix (2026-11-25): capture the minted store id and return it
        # so arm/rearm can park it on the state (pending_reminder_id) and
        # resolve can remove the still-pending entry — a cancelled cr must
        # never leave a timer that still fires. (Carried from Mac commit
        # 967dd07; hand-ported onto this file's member-tenant-fence lineage,
        # whose pre-port shape here is byte-identical to that commit's base.)
        reminder_id = add_reminder.add_reminder(
            due_at_iso,
            message,
            state.get("chat_id"),
            state.get("thread_id"),
            resume_action=resume_action,
            requires_user_decision=False,
        )
        return reminder_id
    _fail(
        f"legacy Telegram-targeted check-in {state['id']} cannot rearm; resolve it with: "
        f"condition_resume.py resolve --id {state['id']} --outcome cancelled"
    )


def cmd_arm(args: argparse.Namespace) -> None:
    if args.max_attempts < 1:
        print("ERROR: --max-attempts must be >= 1", file=sys.stderr)
        sys.exit(1)
    if args.check_in_minutes < 1:
        print("ERROR: --check-in-minutes must be >= 1", file=sys.stderr)
        sys.exit(1)

    # Member ancestry fence: a caller descending from a member worker is bound
    # to that member's tenant even with a stripped env (see _apply_member_ancestry).
    _apply_member_ancestry(new_card=bool(getattr(args, "new_card", False)))
    # A member (env- or ancestry-bound) never mints a card: card creation goes
    # through the operator's surface (orchestrator decision 2026-11-23).
    if getattr(args, "new_card", False) and _is_member_context():
        _member_refuse()

    # WP-J build-tier deferral policy (2026-11-05): a build-tier worker turn
    # may not defer on a pure relative timer. Refused BEFORE the target
    # resolves, so a refusal leaves no state, no reminder and no card.
    _check_build_tier_deferral(args)

    # Escalation fence: resolved BEFORE any card, state or reminder exists.
    member_tenant = _member_scope()

    # Resolved BEFORE the state file or the reminder exists: a refused target,
    # or a card that would not mint, must leave nothing behind.
    conversation_id, chat_id, thread_id = _resolve_target(args)

    # Root resolution for conversation targets (fail-closed on unknown
    # conversation for --conversation-id; --new-card skips the lookup).
    root_task_id = None
    tenant_id = None
    ledger_ok = True
    if conversation_id and member_tenant is not None:
        # A member's target must be PROVEN in its own tenant: every
        # unverifiable branch (no ledger, no tasks table, a locked or failing
        # read, an unknown row) fails closed with the ONE plain refusal - the
        # resolver's own warning/error lines are swallowed, never shown.
        resolved = None
        with contextlib.redirect_stderr(io.StringIO()):
            try:
                resolved = _try_resolve_root_and_tenant(
                    conversation_id, new_card=bool(getattr(args, "new_card", False)),
                    fail_on_missing_row=not bool(getattr(args, "new_card", False)),
                )
            except SystemExit:
                resolved = None
        if resolved is None or not (resolved[2] and resolved[1] == member_tenant):
            _member_refuse()
        root_task_id, tenant_id, ledger_ok = resolved
    elif conversation_id:
        root_task_id, tenant_id, ledger_ok = _try_resolve_root_and_tenant(
            conversation_id, new_card=bool(getattr(args, "new_card", False)),
            fail_on_missing_row=not bool(getattr(args, "new_card", False)),
        )

    cr_id = f"cr-{token_hex(4)}"
    now = now_ist()
    state = {
        "id": cr_id,
        "label": args.label,
        "chat_id": chat_id,
        "thread_id": thread_id,
        "condition": args.condition,
        "action": args.action,
        "check_in_minutes": args.check_in_minutes,
        "max_attempts": args.max_attempts,
        "attempt": 1,
        "status": "active",
        "created_at": now.isoformat(),
        "history": [{"event": "armed", "at": now.isoformat(), "attempt": 1}],
    }
    # WP-L (2026-11-06): the user-readable trigger stored once at arm time;
    # every rearm's reminder mints the SAME value (see _mint_reminder).
    trigger_summary = derive_trigger_summary(args.title, args.short, args.label)
    if trigger_summary:
        state["trigger_summary"] = trigger_summary
    if conversation_id:
        state["conversation_id"] = conversation_id

    # WP-8 (member-tenant-leak wave): a member dispatch stamps its tenant on
    # the arm so member list-views see it while operator arms stay hidden.
    # Additive field only — operator/no-env arms carry no tenant key.
    if member_tenant:
        state["tenant"] = member_tenant

    if args.due_at_iso:
        due_at_iso = args.due_at_iso
    else:
        first_wait = args.first_check_in_minutes if args.first_check_in_minutes is not None else args.check_in_minutes
        due_at_iso = (now + timedelta(minutes=first_wait)).isoformat()

    # cr-cancel fix (2026-11-25): park the minted store id on the state so
    # resolve can remove a still-pending check-in. Set only AFTER the mint
    # returned — a mint that exits (invalid action, busy store) leaves the
    # state file unwritten, exactly as before this fix.
    state["pending_reminder_id"] = _mint_reminder(state, due_at_iso)
    _save_state(state)

    # Append the scheduled_callback marker AFTER the state save (event-only;
    # never touches the tasks table). Telegram-targeted arms write nothing.
    if conversation_id and ledger_ok and root_task_id and tenant_id:
        condition_clamped = _truncate(args.condition, 160)
        readable_time = _humanize_time(due_at_iso)
        step_text = f"Scheduled follow-up: {args.label}. Checks {condition_clamped}. Next check {readable_time}."
        payload = {
            "step": step_text,
            "scheduled_callback": {
                "id": cr_id,
                "label": args.label,
                "condition": condition_clamped,
                "next_check_at": due_at_iso,
                "attempt": 1,
                "max_attempts": args.max_attempts,
            },
        }
        _append_progress_event(root_task_id, tenant_id, payload)

    where = f"conversation {conversation_id}" if conversation_id else f"chat {chat_id} thread {thread_id}"
    print(f"SUCCESS: armed {cr_id} (label={args.label!r}) in {where}, first check at {due_at_iso}")


def cmd_check(args: argparse.Namespace) -> None:
    state = _load_scoped_state(args.id, render=True)
    if state["status"] != "active":
        print(f"Condition-resume {state['id']} is already resolved: status={state['status']!r}. Nothing to do.")
        return

    state.setdefault("history", []).append({"event": "checked", "at": now_ist().isoformat()})
    _save_state(state)

    attempt = state["attempt"]
    max_attempts = state["max_attempts"]
    attempts_remaining = max_attempts - attempt

    lines = [
        f"CONDITION-GATED RESUME [{state['id']}] label={state['label']} attempt={attempt}/{max_attempts}",
        f"CONDITION: {state['condition']}",
        f"ACTION IF MET: {state['action']}",
    ]
    conversation_id = state.get("conversation_id")
    if conversation_id:
        lines += [
            "",
            f"This check is armed in the voice-inbox conversation {conversation_id}, and your",
            "turn runs inside it. Answer the operator in plain language, and if the check",
            "needs a decision from them, ask it there as a question card and then end the",
            "turn (never leave the question in a terminal):",
            f'    python "{_voice_inbox_script("task_input.py")}" create --task {conversation_id} '
            '--kind confirm --prompt "<the yes/no question, in plain language>"',
            "Swap --kind confirm for --kind text to ask in the operator's own words.",
            '--kind choice additionally REQUIRES --param \'options=["<option a>","<option b>"]\'',
            "(1..6 options) and is refused without it, so never print it alone.",
        ]
    lines += [
        "",
        "If the condition is met: perform the action now (respecting any shared-tree claim rules "
        "in scope), then run:",
        f'    python "{SCRIPT_PATH}" resolve --id {state["id"]} --outcome met --note "<short note on what you did>"',
    ]
    if attempts_remaining > 0:
        lines += [
            "",
            f"If the condition is NOT met ({attempts_remaining} attempt(s) remain after this one), run:",
            f'    python "{SCRIPT_PATH}" rearm --id {state["id"]}',
        ]
    else:
        lines += [
            "",
            "If the condition is NOT met: this was the last allowed attempt. Run:",
            f'    python "{SCRIPT_PATH}" resolve --id {state["id"]} --outcome exhausted --note "<why it never met>"',
        ]

    print("\n".join(lines))


def cmd_rearm(args: argparse.Namespace) -> None:
    state = _load_scoped_state(args.id)
    if state["status"] != "active":
        print(f"ERROR: condition-resume {state['id']} is already resolved: status={state['status']!r}", file=sys.stderr)
        sys.exit(1)
    if state["attempt"] >= state["max_attempts"]:
        print(
            f"ERROR: condition-resume {state['id']} has used all {state['max_attempts']} attempts — "
            "call resolve --outcome exhausted instead of rearm",
            file=sys.stderr,
        )
        sys.exit(1)

    state["attempt"] += 1
    now = now_ist()
    state.setdefault("history", []).append({"event": "rearmed", "at": now.isoformat(), "attempt": state["attempt"]})
    due_at_iso = (now + timedelta(minutes=state["check_in_minutes"])).isoformat()

    # cr-cancel fix (2026-11-25): the previous attempt's timer was consumed by
    # the fire that led here, but remove any stale pending entry best-effort
    # so a resolved-while-pending hole cannot reopen across rearms. The save
    # below persists the cleared (then re-set) key.
    _clear_pending_reminder(state)
    state["pending_reminder_id"] = _mint_reminder(state, due_at_iso)
    _save_state(state)

    # Append the scheduled_callback marker (rearm = new time/attempt).
    conversation_id = state.get("conversation_id")
    if conversation_id:
        root_task_id, tenant_id, ledger_ok = _try_resolve_root_and_tenant(
            conversation_id, new_card=False, fail_on_missing_row=False,
        )
        if ledger_ok and root_task_id and tenant_id:
            condition_clamped = _truncate(state["condition"], 160)
            readable_time = _humanize_time(due_at_iso)
            step_text = f"Scheduled follow-up: {state['label']}. Checks {condition_clamped}. Next check {readable_time}."
            payload = {
                "step": step_text,
                "scheduled_callback": {
                    "id": state["id"],
                    "label": state["label"],
                    "condition": condition_clamped,
                    "next_check_at": due_at_iso,
                    "attempt": state["attempt"],
                    "max_attempts": state["max_attempts"],
                },
            }
            _append_progress_event(root_task_id, tenant_id, payload)

    print(f"SUCCESS: rearmed {state['id']} - attempt {state['attempt']}/{state['max_attempts']}, next check at {due_at_iso}")


def _clear_pending_reminder(state: dict) -> bool:
    """Best-effort removal of the state's pending_reminder_id entry from the
    reminders store (cr-cancel fix, 2026-11-25). Tolerant of the entry already
    gone (fired, or removed by an earlier resolve): remove_reminder's False is
    success here. Returns True when the state changed — the key was present AND
    the removal did not hit a busy store — so the caller knows to persist it; a
    busy store returns False and KEEPS the key, so a repeated resolve of the
    same outcome (or a rearm) retries the removal."""
    pending = state.get("pending_reminder_id")
    if not pending:
        return False
    try:
        add_reminder.remove_reminder(pending)
    except add_reminder.ReminderStoreBusy:
        print(
            f"WARNING: reminders store busy — pending reminder {pending} not removed; "
            f"re-resolving {state['id']} with the same outcome retries",
            file=sys.stderr,
        )
        return False
    state.pop("pending_reminder_id", None)
    return True


def cmd_resolve(args: argparse.Namespace) -> None:
    state = _load_scoped_state(args.id)
    if state["status"] != "active":
        if state["status"] == args.outcome:
            # cr-cancel fix (2026-11-25): self-heal path — a previous resolve
            # that hit a busy store left pending_reminder_id behind; re-running
            # the same outcome retries the removal, then reports unchanged.
            if _clear_pending_reminder(state):
                _save_state(state)
            print(f"SUCCESS: {state['id']} already resolved as {args.outcome!r} (unchanged)")
            return
        print(
            f"ERROR: condition-resume {state['id']} is already resolved: "
            f"status={state['status']!r} - not overwritten with {args.outcome!r}",
            file=sys.stderr,
        )
        sys.exit(1)
    state["status"] = args.outcome
    state["resolved_at"] = now_ist().isoformat()
    state["resolution_note"] = args.note or ""
    state.setdefault("history", []).append(
        {"event": "resolved", "at": state["resolved_at"], "outcome": args.outcome}
    )
    _save_state(state)

    # cr-cancel fix (2026-11-25): the resolution is on disk, so remove the
    # still-pending check-in from the reminders store for EVERY outcome —
    # cancelled, met and exhausted alike leave no timer that can fire a turn
    # into the conversation minutes later. The state was saved FIRST, so a
    # crash between the two writes leaves a resolved cr whose stale timer is
    # still blocked at fire time (process_reminders consults this status
    # file), and a re-resolve of the same outcome retries the removal.
    if _clear_pending_reminder(state):
        _save_state(state)

    # Append the scheduled_resolved marker (clears the arm). Telegram-targeted
    # arms (no conversation_id) write nothing.
    conversation_id = state.get("conversation_id")
    if conversation_id:
        root_task_id, tenant_id, ledger_ok = _try_resolve_root_and_tenant(
            conversation_id, new_card=False, fail_on_missing_row=False,
        )
        if ledger_ok and root_task_id and tenant_id:
            note = (args.note or "")
            note_clamped = _truncate(note, 120) if note else ""
            step_text = f"Scheduled follow-up finished ({args.outcome}): {note_clamped}" if note_clamped else f"Scheduled follow-up finished ({args.outcome})"
            payload = {
                "step": step_text,
                "scheduled_resolved": {
                    "id": state["id"],
                    "outcome": args.outcome,
                },
            }
            _append_progress_event(root_task_id, tenant_id, payload)

    print(f"SUCCESS: {state['id']} resolved as {args.outcome!r}")


def cmd_list(_args: argparse.Namespace) -> None:
    # WP-8 (member-tenant-leak wave): under a member tenant env, only arms
    # stamped for THAT tenant are shown; untagged arms are operator-owned and
    # hidden. Env absent/operator → no filter (byte-identical output).
    # _member_scope: the member role with no member tenant refuses.
    member_tenant = _member_scope()
    if not os.path.isdir(STATE_DIR):
        print("No condition-resume state directory yet — nothing armed.")
        return
    rows = sorted(f for f in os.listdir(STATE_DIR) if f.endswith(".json") and not f.endswith(".tmp"))
    if not rows:
        print("No condition-resume entries.")
        return
    for fname in rows:
        if member_tenant is not None:
            # A member never sees another account's files - not even as a
            # traceback naming them when one is unreadable.
            try:
                with open(os.path.join(STATE_DIR, fname), "r", encoding="utf-8") as f:
                    s = json.load(f)
            except (OSError, ValueError):
                continue
            if not isinstance(s, dict) or s.get("tenant") != member_tenant:
                continue
        else:
            with open(os.path.join(STATE_DIR, fname), "r", encoding="utf-8") as f:
                s = json.load(f)
        where = (
            f"conversation {s['conversation_id']}"
            if s.get("conversation_id")
            else f"chat {s['chat_id']} thread {s.get('thread_id')}"
        )
        print(
            f"{s['id']}  status={s['status']:<10} attempt={s['attempt']}/{s['max_attempts']}  "
            f"label={s['label']!r}  {where}"
        )


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Wait for a condition, then run an action, via voice-inbox resume reminders.")
    sub = p.add_subparsers(dest="cmd", required=True)

    arm = sub.add_parser("arm", help="Register a new condition-gated resume.")
    arm.add_argument("--chat-id", default=None,
                     help="RETIRED - refused; use --conversation-id or --new-card")
    arm.add_argument("--thread-id", type=int, default=None,
                     help="RETIRED - refused; use --conversation-id or --new-card")
    arm.add_argument("--conversation-id", default=None,
                     help='Resume into an existing voice-inbox conversation ("vi-<12 hex>") '
                          "(one of the two delivery targets; mutually exclusive with --new-card).")
    arm.add_argument("--new-card", action="store_true",
                     help="Mint the voice-inbox host card in the app before arming, so the "
                          "follow-up is visible to the operator as a card (one command "
                          "instead of a hand-run card + reminder pair).")
    arm.add_argument("--title", default=None,
                     help="--new-card only: the card title (<=60 chars).")
    arm.add_argument("--short", default=None,
                     help="--new-card only: the card's IN SHORT lead, one or two plain sentences.")
    arm.add_argument("--long-file", default=None,
                     help="--new-card only: read the card body from this file. Without it the "
                          "body is derived from the condition and action.")
    arm.add_argument("--skill", default=None,
                     help="--new-card only: the producing skill name (default 'condition-resume').")
    arm.add_argument("--quiet", dest="quiet", action="store_true", default=True,
                     help="--new-card only: create the card quietly (no success page). Default ON — "
                          "internal checks are never operator-visible unless action is needed.")
    arm.add_argument("--no-quiet", dest="quiet", action="store_false",
                     help="--new-card only: opt OUT of the quiet default (the card's success pages). "
                          "Use only for a card that is itself a genuine needs-you ask.")
    arm.add_argument("--label", required=True, help="Short human label, e.g. 'voice-inbox-scroll-fix'.")
    arm.add_argument("--condition", required=True, help="Plain-language condition to check each attempt.")
    arm.add_argument("--action", required=True, help="Plain-language action to perform once the condition is met.")
    arm.add_argument("--check-in-minutes", type=int, default=30, help="Wait between attempts. Default 30.")
    arm.add_argument("--first-check-in-minutes", type=int, default=None,
                      help="Wait before the FIRST attempt, if different from --check-in-minutes.")
    arm.add_argument("--due-at-iso", default=None, help="Exact ISO timestamp for the first attempt, overrides the above.")
    arm.add_argument("--max-attempts", type=int, default=6, help="Give up after this many attempts. Default 6.")
    arm.set_defaults(func=cmd_arm)

    check = sub.add_parser("check", help="Render instructions for the current attempt (called by the fired reminder).")
    check.add_argument("--id", required=True)
    check.set_defaults(func=cmd_check)

    rearm = sub.add_parser("rearm", help="Condition not met yet — schedule the next attempt.")
    rearm.add_argument("--id", required=True)
    rearm.set_defaults(func=cmd_rearm)

    resolve = sub.add_parser("resolve", help="Mark a condition-resume as done (met / exhausted / cancelled).")
    resolve.add_argument("--id", required=True)
    resolve.add_argument("--outcome", required=True, choices=["met", "exhausted", "cancelled"])
    resolve.add_argument("--note", default="")
    resolve.set_defaults(func=cmd_resolve)

    lst = sub.add_parser("list", help="List all condition-resume entries.")
    lst.set_defaults(func=cmd_list)

    return p


if __name__ == "__main__":
    parser = build_parser()
    parsed = parser.parse_args()
    if parsed.func is not cmd_arm:
        _apply_member_ancestry()
    parsed.func(parsed)
