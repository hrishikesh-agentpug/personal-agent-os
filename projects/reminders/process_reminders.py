import os
import sys
import hashlib
import json
import secrets
import re
import shutil
import subprocess
import time
import traceback
from datetime import datetime, timezone, timedelta

from add_reminder import ReminderStoreBusy, reminders_store_lock, _pid_is_alive

pa_home = os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")
REMINDERS_FILE = os.path.join(pa_home, "reminders.json")
# AI-185 (executable-reminder-dispatch design, 2026-09-02, internal §3.2):
# executable reminders are handed to the bot through this queue file; the
# reminder-resume-drain maintenance job pops and injects them as system turns.
PENDING_RESUME_FILE = os.path.join(pa_home, "pending-reminder-resume.json")
# How long a processor waits for another processor's claim to finish (the
# claim holds the lock for milliseconds; sends happen after it is released).
CLAIM_WAIT_S = 10.0

# Lossless fire path: write-ahead in-flight journal, bounded requeue, DLQ, liveness heartbeat
INFLIGHT_FILE = os.path.join(pa_home, "reminders-inflight.json")   # write-ahead claim journal
DLQ_FILE = os.path.join(pa_home, "reminders-dlq.json")             # dead-letter after MAX_FIRE_ATTEMPTS
LIVENESS_FILE = os.path.join(pa_home, "reminders-liveness.json")   # tick heartbeat for the pa watchdog
MAX_FIRE_ATTEMPTS = 3
REPLACE_ATTEMPTS = 5      # append_resume_record os.replace retries on PermissionError
REPLACE_DELAY_S = 0.2
# A journal entry whose claiming process is still alive and whose claim is younger
# than this is IN PROGRESS, not dead: another tick must leave it alone (2026-11-09
# double-fire: a slow tick's entry was requeued by the next minute's tick). The skill
# timeout is 300 s, so a live claim older than 600 s is a hung or reused-PID claim.
CLAIM_LIVE_S = 600.0

def local_tz():
    """Local offset tzinfo: PA_TZ_OFFSET_MINUTES (minutes east of UTC) or UTC
    when unset. The old silent hardcoded default is retired (WB-54) — an unset or
    unparseable offset now warns loudly on stderr and defaults to UTC, so a
    missing env var is never mistaken for a hardcoded offset."""
    raw = os.environ.get("PA_TZ_OFFSET_MINUTES")
    if raw is None or raw == "":
        print("[reminders] PA_TZ_OFFSET_MINUTES not set — defaulting to UTC", file=sys.stderr)
        return timezone.utc
    try:
        return timezone(timedelta(minutes=int(raw)))
    except ValueError:
        print(f"[reminders] PA_TZ_OFFSET_MINUTES={raw!r} is not an integer — defaulting to UTC", file=sys.stderr)
        return timezone.utc

def now_ist():
    # Kept name for callers; env-driven via PA_TZ_OFFSET_MINUTES, not a hardcoded offset.
    return datetime.now(local_tz())

def requires_user_decision(r: dict) -> bool:
    """Whether this reminder's send should carry the Done / 1 h / Tomorrow
    keyboard. Legacy default (AI-207 reminder-delivery wave, 2026-09-05): a
    record without the `requires_user_decision` key renders the keyboard when
    it is text-only and does NOT when it is executable — every live record at
    spec time was text-only, so deploy-day delivery is unchanged."""
    v = r.get("requires_user_decision")
    if v is None:
        return r.get("resume_action") is None
    return bool(v)


def build_reminder_keyboard() -> dict:
    """The Done / 1 h / Tomorrow keyboard, attached by callers only when
    requires_user_decision(r) is true."""
    return {
        "inline_keyboard": [[
            {"text": "✅ Done", "callback_data": "rm:done"},
            {"text": "💤 1 h", "callback_data": "rm:1h"},
            {"text": "🌅 Tomorrow", "callback_data": "rm:tmrw"},
        ]]
    }

def reminder_message_text(msg: str) -> str:
    return f"⏰ *Reminder:* {msg}"

def reminder_dedup_key(r: dict) -> str:
    """Unique card-door dedup identity: `reminder-<id>` when the record has an
    id, else `reminder-<due_at>-<first 8 hex of sha1(message)>` so two distinct
    reminders sharing a due_at can never dedup into one."""
    if r.get("id"):
        return f"reminder-{r['id']}"
    digest = hashlib.sha1(str(r.get("message", "")).encode("utf-8")).hexdigest()[:8]
    return f"reminder-{r.get('due_at') or ''}-{digest}"


def reminder_topic_thread(chat_id, thread_id):
    """`<chat_id>_<thread_id>` conversation key for `pa notify --topic-thread`,
    only when both parts are set; `voice-inbox` or a missing thread means the
    default alerts conversation (None)."""
    if not chat_id or chat_id == "voice-inbox" or thread_id in (None, ""):
        return None
    return f"{chat_id}_{thread_id}"


# `pa notify` exits 0 even when nothing was delivered, so success is read from
# its stdout (exact strings in pa/src/commands/notify-cmd.ts): "Alert sent."
# / "Alert sent (pwa card <id>)." and "Alert suppressed (dedup)." (an identical
# alert was already delivered). "Alert not sent (...)" is a failure.
NOTIFY_OK_MARKERS = ("Alert sent", "Alert suppressed (dedup)")


def send_reminder_card(text: str, chat_id=None, thread_id=None, dedup_key=None) -> None:
    """Deliver one reminder through the pa card door (`pa notify`). Raises
    RuntimeError unless stdout confirms delivery (see NOTIFY_OK_MARKERS), and on
    a non-zero exit, a timeout, or a missing `pa` binary: the caller's retry/DLQ
    path (MAX_FIRE_ATTEMPTS) treats that as a failed send. The body travels on
    stdin (`--body-stdin`), never argv: on Windows `pa` resolves to a .cmd shim
    where cmd.exe would expand %VAR% and truncate at a newline."""
    pa_bin = shutil.which("pa") or shutil.which("pa.cmd")
    if not pa_bin:
        raise RuntimeError("pa binary not found on PATH")
    argv = [pa_bin, "notify", "--subject", "Reminder", "--body-stdin"]
    if dedup_key:
        argv += ["--dedup-key", dedup_key]
    key = reminder_topic_thread(chat_id, thread_id)
    if key:
        argv += ["--topic-thread", key]
    kwargs = {"check": False, "timeout": 60, "capture_output": True, "text": True,
              "input": text, "encoding": "utf-8"}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        res = subprocess.run(argv, **kwargs)
    except subprocess.TimeoutExpired as e:
        raise RuntimeError("pa notify timed out") from e
    if res.returncode != 0:
        raise RuntimeError(f"pa notify exited {res.returncode}")
    out = res.stdout or ""
    if not any(m in out for m in NOTIFY_OK_MARKERS):
        raise RuntimeError(f"pa notify did not confirm delivery: {out.strip()[:200]}")


# ---- Helpers for lossless fire path ----

def _read_list(path: str):
    """Read a JSON list from path. Absent/invalid file = []."""
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, list):
                return data
        except Exception:
            pass
    return []


def _write_list(path: str, items: list):
    """Atomic write of a JSON list via tmp + os.replace."""
    tmp_path = path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(items, f, indent=2)
    os.replace(tmp_path, path)


def _append_list(path: str, item: dict):
    """Atomic append to a JSON list."""
    items = _read_list(path)
    items.append(item)
    _write_list(path, items)


def _write_heartbeat():
    """Write heartbeat to LIVENESS_FILE. NEVER raises (wrap in try/except)."""
    try:
        data = {
            "last_tick_at": now_ist().isoformat(),
            "tz_offset_env": os.environ.get("PA_TZ_OFFSET_MINUTES"),
        }
        tmp_path = LIVENESS_FILE + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(tmp_path, LIVENESS_FILE)
    except Exception as e:
        print(f"[Reminders] LIVENESS: heartbeat write failed: {e}", file=sys.stderr)


def _same_reminder(a: dict, b: dict) -> bool:
    """True iff a and b are equal on every key that does not start with an underscore."""
    return ({k: v for k, v in a.items() if not k.startswith("_")}
            == {k: v for k, v in b.items() if not k.startswith("_")})


def _reminder_identity(r: dict):
    """Identity key for a reminder: id if present else message+due_at pair."""
    if "id" in r:
        return r["id"]
    return f"{r.get('message', '')}|{r.get('due_at', '')}"


def append_resume_record(reminder: dict) -> dict:
    """Append a pending resume record for an executable reminder to
    PENDING_RESUME_FILE. Atomic read-modify-write: temp file + os.replace
    (same pattern as add_reminder.py). An absent file is an empty array."""
    if os.path.exists(PENDING_RESUME_FILE):
        try:
            with open(PENDING_RESUME_FILE, "r", encoding="utf-8") as f:
                records = json.load(f)
        except Exception:
            records = []
        if not isinstance(records, list):
            records = []
    else:
        records = []

    record = {
        "id": f"{reminder['due_at']}-{secrets.token_hex(4)}",
        "queued_at": now_ist().isoformat(),
        "chat_id": reminder.get("chat_id"),
        "thread_id": reminder.get("thread_id"),
        "resume_action": reminder.get("resume_action"),
    }
    records.append(record)

    tmp_path = PENDING_RESUME_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(records, f, indent=2)
    # Windows refuses os.replace over a file another process holds open
    # (PermissionError): bounded retry before giving up.
    for attempt in range(REPLACE_ATTEMPTS):
        try:
            os.replace(tmp_path, PENDING_RESUME_FILE)
            break
        except PermissionError:
            if attempt == REPLACE_ATTEMPTS - 1:
                raise
            time.sleep(REPLACE_DELAY_S)
    return record


def _owner_in_progress(entry: dict) -> bool:
    """True iff the journal entry was claimed by a process that is still alive
    (or whose liveness is unknown) within CLAIM_LIVE_S. Entries without claim
    metadata (legacy / hand-seeded) are treated as dead."""
    pid = entry.get("_claim_pid")
    claimed_at = entry.get("_claimed_at")
    if not isinstance(pid, int) or not claimed_at:
        return False
    try:
        claimed = datetime.fromisoformat(str(claimed_at).replace("Z", "+00:00"))
        if claimed.tzinfo is None:
            claimed = claimed.replace(tzinfo=timezone.utc)
        age = (datetime.now(timezone.utc) - claimed).total_seconds()
    except Exception:
        return False
    # A claim stamped in the future (clock stepped back) is not "young": bound the
    # age on both sides so a reused PID can never pin an entry past CLAIM_LIVE_S.
    if age > CLAIM_LIVE_S or age < -CLAIM_LIVE_S:
        return False
    return _pid_is_alive(pid) is not False


def _journal_edit(reminder: dict, drop: bool = False, clear_action_marker: bool = False) -> None:
    """Edit ONE entry (the first equal to `reminder`) of the in-flight journal under the store lock (the claim
    and requeue passes of other ticks rewrite the same file, so an unlocked
    read-modify-write here would race them). Never raises: a busy lock is a
    warning, and the entry's own markers keep a leftover journal row safe."""
    try:
        with reminders_store_lock(REMINDERS_FILE, wait_s=CLAIM_WAIT_S):
            out = []
            matched = False
            for e in _read_list(INFLIGHT_FILE):
                # Act on the FIRST matching entry only: two byte-identical rows
                # (same reminder sent twice) are dropped one per delivery.
                if not matched and _same_reminder(e, reminder):
                    matched = True
                    if drop:
                        continue
                    if clear_action_marker:
                        e.pop("_action_started", None)
                out.append(e)
            _write_list(INFLIGHT_FILE, out)
    except ReminderStoreBusy:
        print("[Reminders] WARN: store busy, in-flight journal entry left in place", file=sys.stderr)
    except Exception as e:
        print(f"[Reminders] WARN: in-flight journal edit failed: {e}", file=sys.stderr)


# cr-cancel fix (2026-11-25): condition_resume.py arms its check-ins through
# this store, and a cr resolved (cancelled / met / exhausted) AFTER its
# check-in was minted must never fire — a fired turn starts in the
# conversation and closes the operator's open question card. The cr id travels
# in the resume prompt as "[cr-<8hex>]" (condition_resume._resume_prompt; that
# bracket shape is load-bearing for scheduled-arms.ts parsing — never
# reformat the prompt here, only read it).
_CR_PROMPT_ID_RE = re.compile(r"\[(cr-[0-9a-f]{4,})\]")


def cr_already_resolved(r: dict) -> bool:
    """True iff reminder r's resume_action prompt names a condition-resume id
    whose state file exists with a non-active status. Fails OPEN (False) on
    everything uncertain — no resume_action, no cr id in the prompt, a missing
    or unreadable state file, a state without a usable status — so only a
    positively resolved cr is ever suppressed; a live cr always fires."""
    action = r.get("resume_action")
    if not isinstance(action, dict):
        return False
    match = _CR_PROMPT_ID_RE.search(str(action.get("prompt", "")))
    if not match:
        return False
    state_path = os.path.join(pa_home, "condition-resume", match.group(1) + ".json")
    try:
        with open(state_path, "r", encoding="utf-8") as f:
            state = json.load(f)
    except (OSError, ValueError):
        return False
    return isinstance(state, dict) and state.get("status") not in (None, "", "active")


def _partition_due():
    """Read the store and split it into (due, remaining). Writes nothing.
    Returns None when the store cannot be read. A row with an invalid due_at is
    skipped loudly and stays in `remaining`."""
    try:
        with open(REMINDERS_FILE, "r", encoding="utf-8") as f:
            reminders = json.load(f)
    except Exception as e:
        print(f"[Reminders] ERROR: Failed to read {REMINDERS_FILE}: {e}", file=sys.stderr)
        return None

    if not reminders:
        return [], []

    now = now_ist()
    due = []
    remaining = []

    for r in reminders:
        try:
            # .replace("Z","+00:00"): Python <3.11 fromisoformat rejects the
            # bare UTC 'Z' suffix (stock macOS python3 is 3.9 — install-trial
            # leg 2 fail, 2026-09-21).
            due_at = datetime.fromisoformat(r["due_at"].replace("Z", "+00:00"))
            # Ensure due_at is offset-aware for comparison
            if due_at.tzinfo is None:
                due_at = due_at.replace(tzinfo=local_tz())

            if due_at <= now:
                due.append(r)
            else:
                remaining.append(r)
        except Exception as e:
            print(f"[Reminders] SKIP: Invalid due_at '{r.get('due_at')}': {e}", file=sys.stderr)
            remaining.append(r)

    return due, remaining


def _write_store(rows: list):
    """Atomic write of the store: temp file + os.replace onto REMINDERS_FILE.
    May raise."""
    tmp_path = REMINDERS_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(rows, f, indent=2)
    os.replace(tmp_path, REMINDERS_FILE)


def claim_due_reminders():
    """Partition the store under the claim lock: write the not-yet-due
    reminders back and return the due ones. Called only while
    reminders_store_lock(REMINDERS_FILE) is held, so two processors can never
    claim the same reminder. Returns [] when nothing is due or the store cannot
    be read or written."""
    parts = _partition_due()
    if parts is None:
        return []
    due, remaining = parts
    if not due:
        return []
    try:
        _write_store(remaining)
    except Exception as e:
        print(f"[Reminders] ERROR: Failed to save remaining reminders: {e}", file=sys.stderr)
        return []
    return due


def process_reminders():
    """
    Lossless fire path with write-ahead in-flight journal.

    Three states a reminder can die in:
    1. Still in reminders.json (not yet claimed) — safe, will be picked up next tick.
    2. In reminders-inflight.json (claimed, delivery in progress) — requeued on next tick
       via step 2 below.
    3. Delivered (card sent, or resume record queued) — removed
       from the journal.

    Rule R1: removing a row from the store is the commit point of its claim. A move
    between the store and the journal always writes the "to" file before the "from" file,
    so a process killed between the two writes leaves the reminder in at least one file.
    A journal entry whose identity is still present in the store is an uncommitted claim:
    the requeue pass discards it from the journal with no other effect.
    """
    # 1. Write heartbeat FIRST (before REMINDERS_FILE existence check)
    _write_heartbeat()

    if not os.path.exists(REMINDERS_FILE):
        return

    due = []
    kept_in_progress = []
    try:
        with reminders_store_lock(REMINDERS_FILE, wait_s=CLAIM_WAIT_S):
            # 2. If INFLIGHT_FILE has entries, a previous run died mid-delivery:
            #    requeue each entry under the SAME lock as the claim.
            inflight = _read_list(INFLIGHT_FILE)
            kept_in_progress = []
            if inflight:
                store_rows = _read_list(REMINDERS_FILE)
                requeued = []
                dlq_entries = []
                for entry in inflight:
                    # A live claimer is still delivering this entry: never requeue
                    # it (that re-fires an in-progress reminder).
                    if _owner_in_progress(entry):
                        kept_in_progress.append(entry)
                        continue
                    msg = entry.get("message", "<no message>")
                    if any(_same_reminder(entry, row) for row in store_rows if isinstance(row, dict)):
                        # Rule R1: the row is still in the store, so the claim never
                        # committed. Drop the journal entry, nothing else.
                        print(f"[Reminders] NOTE: discarded uncommitted claim (row still in store): {msg}", file=sys.stderr)
                        continue
                    if entry.get("_action_started") and entry.get("resume_action"):
                        # At-most-once for executable reminders: the claim marked the
                        # action as started before it ran, so after a crash we cannot
                        # know whether the resume was queued. Do NOT resend; park it
                        # loudly (a non-empty DLQ also trips the reminders-liveness page).
                        entry["_dlq_reason"] = "executable action may already have run; not resent (at-most-once)"
                        dlq_entries.append(entry)
                        line = f"[Reminders] WARN: executable reminder was claimed but never confirmed done; NOT resent to avoid a duplicate resume (parked in {DLQ_FILE}): {msg}"
                        print(line)
                        print(line, file=sys.stderr)
                        continue
                    attempts = entry.get("_fire_attempts", 1)
                    if attempts >= MAX_FIRE_ATTEMPTS:
                        # Append to DLQ_FILE and print to BOTH stdout and stderr
                        dlq_entries.append(entry)
                        line = f"[Reminders] LIVENESS: dropped to DLQ after {attempts} failed delivery attempts: {msg}"
                        print(line)
                        print(line, file=sys.stderr)
                    else:
                        # Set _fire_attempts = n + 1 and append back to REMINDERS_FILE
                        entry["_fire_attempts"] = attempts + 1
                        entry.pop("_claim_pid", None)
                        entry.pop("_claimed_at", None)
                        requeued.append(entry)
                # Write order (rule R1): store first, then the DLQ, then the journal.
                if requeued:
                    existing = store_rows if isinstance(store_rows, list) else []
                    _write_store(list(existing) + requeued)
                for dlq_entry in dlq_entries:
                    _append_list(DLQ_FILE, dlq_entry)
                _write_list(INFLIGHT_FILE, kept_in_progress)

            # 3. Claim due reminders: journal first, then remove them from the store
            #    (the store write is the commit point), all before the lock releases.
            parts = _partition_due()
            due = parts[0] if parts else []
            remaining = parts[1] if parts else []
            # cr-cancel fix (2026-11-25), defense in depth: a condition-resume
            # resolved after its check-in was minted must never fire. Drop the
            # row outright — it goes neither to `due` nor back to the store —
            # mirroring what resolve's own pending_reminder_id removal does;
            # this catches rows minted before that fix, or resolved after the
            # store read above.
            still_live = []
            resolved_dropped = 0
            for entry in due:
                if cr_already_resolved(entry):
                    print(f"[Reminders] SKIP: condition-resume already resolved; dropping the row: "
                          f"{entry.get('message', '<no message>')}", file=sys.stderr)
                    resolved_dropped += 1
                    continue
                still_live.append(entry)
            due = still_live
            claimed_at = datetime.now(timezone.utc).isoformat()
            for entry in due:
                if "_fire_attempts" not in entry:
                    entry["_fire_attempts"] = 1
                entry["_claim_pid"] = os.getpid()
                entry["_claimed_at"] = claimed_at
                if entry.get("resume_action"):
                    # Claim-before-act: the persistent "action started" mark is
                    # written with the claim, before the resume is queued.
                    entry["_action_started"] = True
            kept = [e for e in kept_in_progress if not any(_same_reminder(e, d) for d in due)]
            _write_list(INFLIGHT_FILE, kept + due)
            # Write the store back when anything was dropped too, or a fully
            # dropped tick would leave the dead row in the store forever.
            if due or resolved_dropped:
                try:
                    _write_store(remaining)
                except Exception as e:
                    print(f"[Reminders] ERROR: Failed to save remaining reminders: {e}", file=sys.stderr)
                    _write_list(INFLIGHT_FILE, kept)
                    due = []

    except ReminderStoreBusy:
        print("[Reminders] SKIP: reminders store is locked by another process; due reminders stay queued for the next run", file=sys.stderr)
        return

    if not due:
        return

    print(f"[Reminders] Processing {len(due)} due reminder(s)...")

    # Send each due reminder: plain reminders through the pa card door
    # (`pa notify`); resume_action reminders through the pending-resume journal.
    for r in due:
        msg = r.get("message", "Reminder!")
        chat_id = r.get("chat_id")
        thread_id = r.get("thread_id")
        card_kwargs = dict(chat_id=chat_id, thread_id=thread_id, dedup_key=reminder_dedup_key(r))

        try:
            if r.get("resume_action"):
                # cr-cancel fix (2026-11-25), defense in depth at the last
                # choke point: the resolve can land between the claim above
                # and this send (separate processes). Re-check the cr state;
                # a resolved cr is dropped from the journal, never queued.
                if cr_already_resolved(r):
                    _journal_edit(r, drop=True)
                    print(f"[Reminders] SKIP: condition-resume resolved since claim; not firing: {msg}",
                          file=sys.stderr)
                    continue
                # AI-185: queue the executable payload for the reminder-resume-drain
                # job. Queue-append failure falls back to the plain card so
                # delivery is never lost.
                try:
                    append_resume_record(r)
                except Exception as e:
                    # 2026-11-17: NO card fallback (a machine-speak card while the
                    # resume never ran was the live defect). Log the full cause and
                    # let the requeue/DLQ path retry it next tick.
                    print(f"[Reminders] ERROR: resume queue append failed for '{msg}': {type(e).__name__}: {e}", file=sys.stderr)
                    traceback.print_exc(file=sys.stderr)
                    # Nothing was executed: the claim's action mark is void, so the
                    # requeue pass retries it instead of parking it at-most-once.
                    _journal_edit(r, clear_action_marker=True)
                    raise

                # The action is queued: the reminder is DONE.
                _journal_edit(r, drop=True)
                print(f"[Reminders] Queued executable reminder: {msg}")
                continue
            else:
                send_reminder_card(reminder_message_text(msg), **card_kwargs)
                print(f"[Reminders] Sent: {msg}")

            # Plain reminder sent: remove from INFLIGHT_FILE (under the store lock)
            _journal_edit(r, drop=True)

        except SystemExit:
            print(f"[Reminders] FAILED to send: {msg}")
            print(f"[Reminders] LIVENESS: send failed, '{msg}' stays in the inflight journal (attempt {r.get('_fire_attempts', 1)}/{MAX_FIRE_ATTEMPTS}) and requeues on the next tick", file=sys.stderr)
        except Exception:
            print(f"[Reminders] FAILED to send: {msg}")
            print(f"[Reminders] LIVENESS: send failed, '{msg}' stays in the inflight journal (attempt {r.get('_fire_attempts', 1)}/{MAX_FIRE_ATTEMPTS}) and requeues on the next tick", file=sys.stderr)

if __name__ == "__main__":
    process_reminders()