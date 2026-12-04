"""
Process due reminders from reminders.json in this skill's directory.

Each reminder: {"due_at": "<ISO8601>", "message": "...", "conversation": "0_0"}

Delivery is the voice-inbox card door (telegram-elimination wave, 2026-11-15:
the Telegram builder is gone). Each due reminder is minted as one
task_complete.py --create card in the operator's lanes, homed with the
reminder's optional "conversation" key. Card-writer resolution order: the
PA_TASK_COMPLETE_SCRIPT env override, then PA_FRAMEWORK_ROOT, then a checkout
walk-up from this file. When no card writer resolves — or a card write fails —
the script does not crash and never drops silently: it prints a loud WARN and
writes the reminder to the local outbox (`$PA_HOME/outbox/`) instead, so a
bare install still completes. The framework's full reminder engine
(projects/reminders in the pa-framework repo) adds conditional keyboards,
executable resume dispatch, and ref-ID minting on top of this minimal sample.
"""
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REMINDERS_FILE = os.path.join(SCRIPT_DIR, "reminders.json")
OUTBOX_DIR = os.path.join(os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa"), "outbox")


def task_complete_script():
    """Locate the card writer: env override, then PA_FRAMEWORK_ROOT, then the
    checkout walk-up from this file."""
    override = os.environ.get("PA_TASK_COMPLETE_SCRIPT")
    if override:
        return override
    candidates = []
    root = os.environ.get("PA_FRAMEWORK_ROOT")
    if root:
        candidates.append(os.path.join(root, "projects", "voice-inbox",
                                       "scripts", "task_complete.py"))
    candidates.append(os.path.join(SCRIPT_DIR, "..", "..", "..",
                                   "projects", "voice-inbox", "scripts",
                                   "task_complete.py"))
    for c in candidates:
        if os.path.isfile(c):
            return os.path.abspath(c)
    return None


def deliver_via_card(message: str, conversation) -> bool:
    """One card per reminder (the send_operator pattern). Returns False when
    the card door is unavailable or the write fails — deliver() then uses the
    outbox floor."""
    script = task_complete_script()
    if not script:
        return False
    argv = [sys.executable, script, "--create", "--skill", "reminders",
            "--title", "Reminder",
            "--short", message[:200],
            "--quiet"]
    if conversation:
        argv += ["--home-topic", str(conversation)]
    try:
        proc = subprocess.run(argv, check=False, timeout=60,
                              capture_output=True, text=True)
    except Exception as e:
        print(f"[reminders] card write failed: {e}", file=sys.stderr)
        return False
    if proc.returncode == 0:
        return True
    detail = (proc.stderr or proc.stdout or "").strip()
    print(f"[reminders] card write failed (exit {proc.returncode}): "
          f"{detail[:200]}", file=sys.stderr)
    return False


def deliver(message: str, conversation) -> None:
    if deliver_via_card(message, conversation):
        print(f"[reminders] delivered as card: {message}")
        return
    # Loud floor: no card writer resolvable, or the write failed — the outbox
    # file is the delivery surface. Never a silent drop, never a crash.
    print("[reminders] WARN: card door unavailable — delivering to the local "
          "outbox instead", file=sys.stderr)
    os.makedirs(OUTBOX_DIR, exist_ok=True)
    path = os.path.join(OUTBOX_DIR, f"reminder-{int(time.time() * 1000)}.txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write(message)
    print(f"[reminders] delivered to outbox: {path}")


def main() -> None:
    if not os.path.exists(REMINDERS_FILE):
        return  # nothing scheduled
    with open(REMINDERS_FILE, encoding="utf-8") as f:
        reminders = json.load(f)
    if not isinstance(reminders, list) or not reminders:
        return

    now = datetime.now(timezone.utc)
    due, remaining = [], []
    for r in reminders:
        try:
            # .replace("Z","+00:00"): Python <3.11 fromisoformat rejects the
            # bare UTC 'Z' suffix (stock macOS python3 is 3.9 — install-trial
            # leg 2 fail, 2026-09-21).
            due_at = datetime.fromisoformat(r["due_at"].replace("Z", "+00:00"))
            if due_at.tzinfo is None:
                due_at = due_at.replace(tzinfo=timezone.utc)
            (due if due_at <= now else remaining).append(r)
        except Exception as e:
            print(f"[reminders] skipping malformed entry: {e}", file=sys.stderr)
            remaining.append(r)

    if not due:
        return

    # Persist the remaining reminders BEFORE sending — atomic-ish via .tmp + rename.
    tmp = REMINDERS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(remaining, f, indent=2)
    os.replace(tmp, REMINDERS_FILE)

    for r in due:
        deliver(f"⏰ Reminder: {r.get('message', '(no message)')}", r.get("conversation"))


if __name__ == "__main__":
    main()
