#!/usr/bin/env python3
"""Rename junk-named Telegram topics in the shared registry (operator tool).

NOT part of the nightly path: no scheduler entry, no skill. The operator flow:

  1. python rename_topics.py propose --chat <chatId>
     Prints the chat's registry entries as JSON lines {topicKey, name,
     description} (descriptions included) for an LLM judgment pass.
  2. Have an LLM produce a map {topicKey: newName} for the fragment-named
     topics, each name a Title-Case noun phrase (validate_topic_name's rule).
  3. python rename_topics.py apply --map <file>            (dry run: prints
     the planned renames, makes NO API calls, writes nothing)
     python rename_topics.py apply --map <file> --yes      (editForumTopic
     per topic, then the registry entry's name is rewritten, description
     preserved)

Per-entry guards on apply: the key must exist in the registry, newName must
pass validate_topic_name, and newName must not case-insensitively match a
DIFFERENT existing topic — violations print `SKIP <key>: <reason>` and
continue. API or registry failure prints `FAILED <key>: <redacted error>` and
continues. Summary line `TOPIC_RENAME_RESULT: applied=<n> failed=<m>
skipped=<k>`; exit 1 when failed>0, else 0 (a dry run always exits 0).
INDEX.md needs no write — topic_brains.py finalize regenerates it from the
registry nightly. Best run in a bot-stop window (the bot rewrites topic names
on registry changes; see the wave spec's risk register).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from route_task import (  # noqa: E402
    TOPIC_NAME_MAX,
    existing_thread_for_name,
    load_topic_registry,
    pa_home,
    validate_topic_name,
)
# pa/scripts holds the helpers both packages share; located from this file so the
# import does not depend on cwd or PYTHONPATH.
sys.path.append(str(Path(__file__).resolve().parents[3] / "pa" / "scripts"))
from dir_lock_refusal import _refused_lock_age_ms  # noqa: E402

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError, OSError):
        pass


def registry_path() -> str:
    return os.path.join(pa_home(), "telegram-topic-names.json")


# --- Topic-registry mutex (2026-09-25 channel wave W1) ------------------------
# Replica of route_task.topic_registry_lock — the same mkdir-lock mechanics
# (stale window, retry budget, fail-loud, rmdir release) so every registry
# writer serializes on ONE proper-lockfile-compatible dir lock. The terminal
# error adapts to this file's per-topic fail-soft convention: a held lock
# raises RuntimeError (the apply loop reports `FAILED <key>` and continues)
# instead of route_task's process-exiting fail().

TOPIC_REGISTRY_LOCK_STALE_MS = 5_000
TOPIC_REGISTRY_LOCK_RETRIES = 5
TOPIC_REGISTRY_LOCK_MIN_SLEEP_S = 0.05
TOPIC_REGISTRY_LOCK_MAX_SLEEP_S = 0.5


@contextmanager
def topic_registry_lock() -> Iterator[None]:
    """Acquire the shared topic-registry mutex; release on exit (never throws
    on release). Verbatim port of route_task.topic_registry_lock — see its
    docstring for the stale-steal and fail-loud contract. NOT reentrant."""
    lock_dir = registry_path() + ".lock"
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
                    raise RuntimeError(
                        "topic registry is locked by another writer (live lock held past "
                        f"{TOPIC_REGISTRY_LOCK_RETRIES} retries); not writing unguarded — "
                        "rerun this command once the other writer finishes")
                time.sleep(sleep_s)
                sleep_s = min(sleep_s * 2, TOPIC_REGISTRY_LOCK_MAX_SLEEP_S)
            # Vanish/steal paths retry immediately, but every path counts: a
            # hard ceiling stops a pathological acquire/vanish cycle from
            # spinning forever — falling through UNLOCKED (the alternative)
            # is the exact silent loss this mutex exists to prevent.
            attempts += 1
            if attempts > TOPIC_REGISTRY_LOCK_RETRIES * 3:
                raise RuntimeError(
                    "topic registry lock kept racing (vanished/stale repeatedly); "
                    "not writing unguarded — rerun this command")
    try:
        yield
    finally:
        try:
            os.rmdir(lock_dir)
        except OSError:
            pass  # stolen by a stale-check or already gone


def split_topic_key(topic_key: str) -> tuple[str, str] | None:
    """`<chatId>_<threadId>` -> (chat_str, thread_str); None when malformed."""
    chat_str, sep, thread_str = topic_key.rpartition("_")
    if not sep or not chat_str.lstrip("-").isdigit() or not thread_str.isdigit():
        return None
    return chat_str, thread_str


def rewrite_registry_entry(chat_str: str, thread_str: str, new_name: str) -> None:
    """Rewrite one registry entry's `name` (description and any other keys
    preserved) via register_new_topic's exact tmp+os.replace mechanism. The
    whole read-modify-write runs under topic_registry_lock (2026-09-25 channel
    wave): the fresh load inside the lock is what keeps a concurrent writer's
    entry from being clobbered by this save. The in-lock load is STRICT
    (§3.3.3): an unparseable registry raises — the tolerant {}-on-corrupt
    read would overwrite the whole registry with this one entry."""
    with topic_registry_lock():
        path = registry_path()
        if os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as fh:
                    registry = json.load(fh)
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"topics file malformed inside rename: {exc}") from exc
            if not isinstance(registry, dict):
                raise RuntimeError("topics file malformed inside rename: "
                                   "expected an object keyed by chat id")
        else:
            registry = {}
        chat = registry.get(chat_str)
        entry = chat.get(thread_str) if isinstance(chat, dict) else None
        if isinstance(entry, dict):
            entry["name"] = new_name
        else:
            entry = {"name": new_name}
        existing_bucket = registry.get(chat_str)
        if existing_bucket is not None and not isinstance(existing_bucket, dict):
            raise RuntimeError(f"topics file malformed inside rename (bucket "
                               f"'{chat_str}' is not an object)")
        registry.setdefault(chat_str, {})[thread_str] = entry
        path = registry_path()
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(registry, fh, indent=2, ensure_ascii=False)
        os.replace(tmp, path)


def plan_renames(registry: dict, mapping: dict) -> tuple[list[tuple[str, str, str, str]], int]:
    """Validate every map entry against the registry. Returns
    ((topic_key, chat_str, thread_str, new_name) for the VALID entries, skip
    count); each violation prints `SKIP <key>: <reason>` and is skipped."""
    plans: list[tuple[str, str, str, str]] = []
    skipped = 0
    for key, new_name in mapping.items():
        parts = split_topic_key(key)
        chat = registry.get(parts[0]) if parts else None
        entry = chat.get(parts[1]) if (parts is not None and isinstance(chat, dict)) else None
        if parts is None or entry is None:
            print(f"SKIP {key}: not in the registry")
            skipped += 1
            continue
        if not isinstance(new_name, str) or not validate_topic_name(new_name):
            print(f"SKIP {key}: invalid name {new_name!r} (Title-Case noun phrase, "
                  f"1-5 words, <={TOPIC_NAME_MAX} chars, no sentence punctuation)")
            skipped += 1
            continue
        owner = existing_thread_for_name(registry, parts[0], new_name)
        if owner is not None and str(owner) != parts[1]:
            print(f"SKIP {key}: name {new_name!r} collides with existing topic "
                  f"{parts[0]}_{owner}")
            skipped += 1
            continue
        plans.append((key, parts[0], parts[1], new_name))
    return plans, skipped


def cmd_propose(args: argparse.Namespace) -> int:
    """Print the chat's registry entries as JSON lines for the judgment pass."""
    chat_key = str(args.chat)
    registry = load_topic_registry()
    chat = registry.get(chat_key)
    if not isinstance(chat, dict):
        print(f"no registry entries for chat {chat_key}")
        return 0
    for thread_str, entry in chat.items():
        name = entry if isinstance(entry, str) else (
            entry.get("name") if isinstance(entry, dict) else None)
        if not isinstance(name, str):
            continue
        description = entry.get("description") if isinstance(entry, dict) else None
        print(json.dumps({"topicKey": f"{chat_key}_{thread_str}", "name": name,
                          "description": description}, ensure_ascii=False))
    return 0


def cmd_apply(args: argparse.Namespace) -> int:
    try:
        with open(args.map, encoding="utf-8") as fh:
            mapping = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        print(f"cannot load map file {args.map}: {exc}")
        return 1
    if not isinstance(mapping, dict):
        print(f"map file must be a JSON object {{topicKey: newName}}: {args.map}")
        return 1
    plans, skipped = plan_renames(load_topic_registry(), mapping)
    if not args.yes:
        registry = load_topic_registry()
        for key, _chat_str, _thread_str, new_name in plans:
            old_name = ""
            parts = split_topic_key(key)
            if parts is not None:
                chat = registry.get(parts[0])
                entry = chat.get(parts[1]) if isinstance(chat, dict) else None
                old_name = entry if isinstance(entry, str) else (
                    entry.get("name") if isinstance(entry, dict) else "")
            print(f"RENAME {key}: {old_name} -> {new_name}")
        print(f"DRY-RUN: {len(plans)} rename(s) planned (pass --yes to apply)")
        return 0
    # WP-12 (2026-11-15): the editForumTopic arm is RETIRED with the bot
    # tree - every rename plan refuses loudly; telegram-keyed registry rows
    # are frozen and no token is ever loaded.
    applied = failed = 0
    for key, chat_str, thread_str, new_name in plans:
        print(f"FAILED {key}: WP-12 retired the forum-topic rename arm "
              "(the bot tree is gone); telegram-keyed registry rows are frozen")
        failed += 1
        continue
    # The armed rename loop (editForumTopic + per-topic registry rewrite)
    # died with the bot tree at WP-12 — the refusal loop above is the only
    # path. The dead `if False:` copy of the armed loop held `continue`
    # outside any loop, a SyntaxError, so it is removed rather than kept
    # out of reach; the rename arm stays off (WP-12 semantics unchanged).
    print(f"TOPIC_RENAME_RESULT: applied={applied} failed={failed} skipped={skipped}")
    return 1 if failed > 0 else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Rename junk-named Telegram topics (operator tool; propose then apply)")
    subparsers = parser.add_subparsers(dest="command", required=True)
    propose = subparsers.add_parser(
        "propose", help="print the chat's registry entries as JSON lines "
                        "{topicKey, name, description} for a judgment pass")
    propose.add_argument("--chat", required=True, help="chat id whose topics to list")
    propose.set_defaults(func=cmd_propose)
    apply_parser = subparsers.add_parser(
        "apply", help="apply a {topicKey: newName} rename map (dry run unless --yes)")
    apply_parser.add_argument("--map", required=True, help="path to the JSON rename map")
    apply_parser.add_argument("--yes", action="store_true",
                              help="call editForumTopic and rewrite the registry "
                                   "(default: dry run, no API calls)")
    apply_parser.set_defaults(func=cmd_apply)
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
