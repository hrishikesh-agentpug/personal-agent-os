#!/usr/bin/env python3
"""Re-home dead telegram-stamped registry topics to live pwa successors.

2026-11-16 telegram-rehome wave, WP-A (D1 writer). Spec:
plans/2026-11-16-telegram-rehome-and-card-title-wave-SPEC.md §1/§2 WP-A.

The bot excision (WP-12, 2026-11-15) left every `channel: "telegram"`-stamped
(or absent-channel non-zero-scope, or hidden) registry row pointing at a dead
transport: a route into such a key lands in route-queue.jsonl, which has no
consumer. This script marks each dead row `hidden: true` (field-merge on the
raw entry — never a whole-entry overwrite) and mints a live `0_<seq>` pwa
successor carrying the original name verbatim, a re-home provenance
description, `area_id` + `lineage.parent` naming the old key, and the old
row's kind/seed_id/tokens when present. The successor lookup prefers an
EXISTING successor (area_id link, then lineage.parent link, then a
case-insensitive name match against live chat-0 rows — a same-named topic is
REUSED, never duplicated), so the script is idempotent.

Dead-row classification (spec §1, shared by WP-B/WP-C): a row OUTSIDE chat `0`
whose `channel` is `"telegram"`, OR whose `channel` is absent (absent ⇒
non-zero scope ⇒ telegram), OR which is `hidden: true`. Chat-`0` rows are
never dead and never re-homed. A hidden dead row with a successor link
reports `already-done`; a hidden row without one is a consolidation decision
and is left alone (`skipped-hidden`). Legacy bare-string rows outside chat `0`
are dead; when marked they upgrade to `{"name": <str>, "channel": "telegram",
"hidden": true}`.

Usage:
    python rehome_telegram_topics.py            # DRY-RUN (default): no writes
    python rehome_telegram_topics.py --apply    # write the re-home

Output: one line per row `old -> new (name)` (`old -> merged-into 0_x (name)`
when the name-match arm supplied the successor), a summary line
`dead=N rehomed=M merged=K already-done=A skipped-hidden=H`, and a final
`APPLIED` line iff `--apply` wrote. Exit 0 on success; fail() (nonzero) on
lock refusal / strict-parse failure. The whole batch runs inside ONE
topic_registry_lock section; the write is the route_task mint's atomic
tmp+os.replace form (json.dump indent=2 ensure_ascii=False, newline="\n").
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from route_task import (  # noqa: E402  (sibling-import precedent: backfill_system_origin.py)
    _load_topic_registry_strict,
    fail,
    pa_home,
    topic_registry_lock,
)

REHOME_WAVE = "telegram-rehome wave 2026-11-16"
CARRY_KINDS = ("standing", "ops")


def _entry_name(entry) -> str:
    if isinstance(entry, str):
        return entry
    name = entry.get("name") if isinstance(entry, dict) else None
    return name if isinstance(name, str) else ""


def _is_dead(entry) -> bool:
    """Spec §1 dead rule for a row OUTSIDE chat '0' (chat-0 never reaches
    this): hidden, telegram-stamped, or absent channel (⇒ telegram)."""
    if isinstance(entry, str):
        return True  # bare string ⇒ no channel ⇒ telegram
    if entry.get("hidden"):
        return True
    channel = entry.get("channel")
    return channel == "telegram" or channel is None


def _find_successor(chat0: dict, old_key: str, dead_name: str):
    """Spec §1 successor lookup order, among chat-'0' entries that are NOT
    hidden: (a) area_id == old_key; else (b) lineage.parent == old_key
    (newest splitAt wins); else (c) case-insensitive name match.
    Returns (thread_str, how) where how is 'link' | 'name', or (None, None)."""
    # (a) area_id link
    for thread_str, entry in chat0.items():
        if not isinstance(entry, dict) or entry.get("hidden"):
            continue
        if entry.get("area_id") == old_key:
            return thread_str, "link"
    # (b) lineage.parent link, newest splitAt wins
    best = None  # (splitAt, thread_str)
    for thread_str, entry in chat0.items():
        if not isinstance(entry, dict) or entry.get("hidden"):
            continue
        lineage = entry.get("lineage")
        if isinstance(lineage, dict) and lineage.get("parent") == old_key:
            split = lineage.get("splitAt") or ""
            if best is None or split > best[0]:
                best = (split, thread_str)
    if best is not None:
        return best[1], "link"
    # (c) case-insensitive name match
    dead_lower = dead_name.lower()
    for thread_str, entry in chat0.items():
        if isinstance(entry, dict) and entry.get("hidden"):
            continue
        if _entry_name(entry).lower() == dead_lower:
            return thread_str, "name"
    return None, None


def _successor_row(entry, old_key: str) -> dict:
    """Spec §1 D1 successor row shape (field names pinned; see the spec
    literal). The old description (when present) keeps its text with the
    re-home provenance appended; an empty one takes the sentence form."""
    name = _entry_name(entry)
    old_thread = old_key.rsplit("_", 1)[-1] if "_" in old_key else old_key
    original_desc = ""
    if isinstance(entry, dict):
        original_desc = entry.get("description") or ""
    if original_desc:
        description = f"{original_desc} (re-homed from telegram thread {old_thread}, {REHOME_WAVE})"
    else:
        description = f"Re-homed from telegram thread {old_thread}, {REHOME_WAVE}."
    row = {"name": name, "description": description, "channel": "pwa"}
    if isinstance(entry, dict):
        kind = entry.get("kind")
        if kind in CARRY_KINDS:  # NEVER 'bucket'; omitted when absent
            row["kind"] = kind
        if entry.get("seed_id"):
            row["seed_id"] = entry["seed_id"]
        if entry.get("tokens"):
            row["tokens"] = entry["tokens"]
    row["area_id"] = old_key
    row["lineage"] = {"parent": old_key,
                      "splitAt": datetime.now(timezone.utc).isoformat()}
    return row


def _hide(chat: dict, thread_str: str, entry) -> None:
    """Mark the old row hidden — field-merge on the RAW dict, never a
    whole-entry overwrite; a legacy bare-string row upgrades to the pinned
    dict shape when marked."""
    if isinstance(entry, dict):
        entry["hidden"] = True
    else:
        chat[thread_str] = {"name": entry, "channel": "telegram", "hidden": True}


# --- Lane-librarian merge machinery (WP-L2, wave `libn`, 2026-11-18) --------
# `--map MANIFEST [--apply]`: stamp `merged_into` on successor-less dead rows
# from a merge manifest (SPEC §3); `--undo-map MANIFEST`: remove exactly those
# stamps (value-matched) and the created marker row (shape-matched). Spec:
# plans/2026-11-18-lane-librarian-SPEC.md §2.1/§3. Dry-run is the default for
# --map; --undo-map acts directly (it is the §6 rollback command itself).

APPLIED_RECORD_NAME = "lane-merge-manifest-applied.json"


def _valid_from_key(value) -> bool:
    r"""`^-?\d+_\d+$` without re: optional minus, digits, underscore, digits."""
    if not isinstance(value, str) or "_" not in value:
        return False
    chat, _, thread = value.rpartition("_")
    body = chat[1:] if chat.startswith("-") else chat
    return bool(body) and body.isdigit() and bool(thread) and thread.isdigit()


def _valid_into(value) -> bool:
    r"""`^0_\d+$` without re."""
    if not isinstance(value, str) or not value.startswith("0_"):
        return False
    thread = value[len("0_"):]
    return bool(thread) and thread.isdigit()


def _load_merge_manifest(path: str) -> dict:
    """Manifest validator in topic_consolidation migrate --manifest's shape
    (correction 3): version == 1, typed rows, malformed ⇒ fail()."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            manifest = json.load(fh)
    except (OSError, ValueError) as exc:
        fail(f"merge manifest unreadable ({path}): {exc}")
    if not isinstance(manifest, dict) or manifest.get("version") != 1:
        fail(f"merge manifest malformed ({path}): version must be 1")
    if not isinstance(manifest.get("wave"), str) or not manifest["wave"]:
        fail(f"merge manifest malformed ({path}): wave must be a non-empty string")
    merges = manifest.get("merges")
    if not isinstance(merges, list) or not merges:
        fail(f"merge manifest malformed ({path}): merges must be a non-empty list")
    for idx, row in enumerate(merges):
        if not isinstance(row, dict):
            fail(f"merge manifest malformed ({path}): row {idx} is not an object")
        if not _valid_from_key(row.get("from_key")):
            fail(f"merge manifest malformed ({path}): row {idx} from_key must "
                 f"match ^-?\\d+_\\d+$")
        if not _valid_into(row.get("into")):
            fail(f"merge manifest malformed ({path}): row {idx} into must "
                 f"match ^0_\\d+$")
        if not isinstance(row.get("name"), str) or not row["name"]:
            fail(f"merge manifest malformed ({path}): row {idx} name must be "
                 f"a non-empty string")
        if not isinstance(row.get("create_row", False), bool):
            fail(f"merge manifest malformed ({path}): row {idx} create_row "
                 f"must be a boolean")
    return manifest


def _marker_description(wave: str, into: str, target_name: str) -> str:
    return (f"Mapping marker for the {wave} - this telegram key had no "
            f"registry row; its deliveries map to {into} ({target_name}).")


def _marker_row(name: str, wave: str, into: str, target_name: str) -> dict:
    """The §3 marker-row shape (pinned): hidden telegram row carrying the
    merged_into stamp — never a route candidate, never a fold target."""
    return {"name": name, "description": _marker_description(wave, into, target_name),
            "channel": "telegram", "hidden": True, "merged_into": into}


def _is_marker_row(entry, name: str, wave: str, into) -> bool:
    """Exact created-shape check (name + hidden + merged_into + description
    prefix) — undo deletes the marker row ONLY through this."""
    return (isinstance(entry, dict)
            and entry.get("name") == name
            and entry.get("hidden") is True
            and entry.get("merged_into") == into
            and isinstance(entry.get("description"), str)
            and entry["description"].startswith(
                f"Mapping marker for the {wave} - this telegram key had no "
                f"registry row;"))


def _chat_scope_for(registry: dict, chat_str: str) -> dict:
    chat = registry.get(chat_str)
    if not isinstance(chat, dict):
        chat = {}
        registry[chat_str] = chat
    return chat


def _find_entry(registry: dict, key: str):
    """(chat dict, stored thread key, entry) for a `<chat>_<thread>` key;
    thread keys match exactly or by int-canonical value. (chat, None, None)
    when the chat exists but no row does; (None, None, None) when the chat
    itself is missing or the key is malformed."""
    chat_str, sep, thread_str = key.rpartition("_")
    if not sep:
        return None, None, None
    chat = registry.get(chat_str)
    if not isinstance(chat, dict):
        return None, None, None
    if thread_str in chat:
        return chat, thread_str, chat[thread_str]
    try:
        thread_int = int(thread_str)
    except ValueError:
        return chat, None, None
    for stored in chat:
        try:
            if int(str(stored)) == thread_int:
                return chat, stored, chat[stored]
        except (TypeError, ValueError):
            continue
    return chat, None, None


def _chat0_target(chat0: dict, into: str):
    """The live chat-`0` row an `0_<seq>` key names (exact or int-canonical),
    or None."""
    thread_str = into[len("0_"):]
    if thread_str in chat0:
        return chat0[thread_str]
    try:
        thread_int = int(thread_str)
    except ValueError:
        return None
    for stored, value in chat0.items():
        try:
            if int(str(stored)) == thread_int:
                return value
        except (TypeError, ValueError):
            continue
    return None


def _write_registry_locked(registry: dict, path: str) -> None:
    """The route_task mint's atomic tmp+os.replace form (json.dump indent=2
    ensure_ascii=False, newline="\n")."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(registry, fh, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def _write_json_atomic(path: str, payload: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(payload, fh, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def _run_map(apply: bool, manifest_path: str) -> int:
    manifest = _load_merge_manifest(manifest_path)
    wave = manifest["wave"]
    path = os.path.join(pa_home(), "telegram-topic-names.json")
    record_path = os.path.join(pa_home(), APPLIED_RECORD_NAME)
    lines: list[str] = []
    mapped = created = already = refused = 0
    applied_rows: list[dict] = []
    refusal_rows: list[dict] = []
    changed = False

    def refuse(from_key: str, reason: str) -> None:
        nonlocal refused
        refused += 1
        refusal_rows.append({"from_key": from_key, "reason": reason})
        lines.append(f"REFUSED {from_key}: {reason}")

    with topic_registry_lock():
        registry = _load_topic_registry_strict("lane-merge --map")
        chat0 = registry.get("0")
        if not isinstance(chat0, dict):
            fail("topics file malformed inside lane-merge: chat '0' is not "
                 "an object")

        for row in manifest["merges"]:
            from_key = row["from_key"]
            into = row["into"]
            name = row["name"]
            target = _chat0_target(chat0, into)
            if not isinstance(target, dict) or target.get("hidden"):
                refuse(from_key, f"target {into} is not a live pwa lane")
                continue
            target_name = target.get("name")
            target_name = target_name if isinstance(target_name, str) else ""

            chat, stored, entry = _find_entry(registry, from_key)
            if row.get("create_row"):
                # the §3 marker is a TELEGRAM-key construct; a `0_*` from_key
                # would mint a hidden row INSIDE chat `0` (the fold-un-hide
                # resurrectable class) — never
                if from_key.rpartition("_")[0] == "0":
                    refuse(from_key, "create_row refuses a chat-`0` from_key "
                                     "(the marker row is a telegram-key "
                                     "construct)")
                    continue
                if stored is None:
                    chat = _chat_scope_for(registry, from_key.rpartition("_")[0])
                    chat[from_key.rpartition("_")[2]] = _marker_row(
                        name, wave, into, target_name)
                    created += 1
                    changed = True
                    applied_rows.append(
                        {"from_key": from_key, "into": into, "created": True})
                    lines.append(f"{from_key} -> {into} ({name})")
                elif _is_marker_row(entry, name, wave, into):
                    already += 1
                    lines.append(f"{from_key} -> already-done")
                else:
                    refuse(from_key, "row already exists with a different "
                                     "shape (create_row refused)")
                continue

            if stored is None:
                refuse(from_key, "no registry row carries this key")
                continue
            # SPEC WP-L2: "the row must exist and classify dead (`_is_dead`)" —
            # merged_into is stamped on DEAD rows only (§2.1: never on a live
            # row); a chat-`0` row is never dead.
            if from_key.rpartition("_")[0] == "0" or not _is_dead(entry):
                refuse(from_key, "row is not a dead registry row "
                                 "(never stamp a live row)")
                continue
            frozen_name = _entry_name(entry)
            if frozen_name != name:
                refuse(from_key, f"frozen name {frozen_name!r} does not match "
                                 f"manifest name {name!r}")
                continue
            existing = entry.get("merged_into") if isinstance(entry, dict) else None
            if existing == into:
                already += 1
                lines.append(f"{from_key} -> already-done")
                continue
            if isinstance(existing, str) and existing:
                refuse(from_key, f"already stamped merged_into {existing!r} "
                                 f"(never overwrite)")
                continue
            if not isinstance(entry, dict):
                # legacy bare-string row: upgrade to the pinned dead shape
                # (the _hide precedent) before the field-merge
                chat[stored] = {"name": entry, "channel": "telegram",
                                "hidden": True}
                entry = chat[stored]
            entry["merged_into"] = into
            mapped += 1
            changed = True
            applied_rows.append(
                {"from_key": from_key, "into": into, "created": False})
            lines.append(f"{from_key} -> {into} ({name})")

        if apply and (mapped + created) > 0:
            _write_registry_locked(registry, path)
            _write_json_atomic(record_path, {
                "version": 1,
                "wave": wave,
                "appliedAt": datetime.now(timezone.utc).isoformat(),
                "rows": applied_rows,
                "refusals": refusal_rows,
            })

    for line in lines:
        print(line)
    print(f"merges={len(manifest['merges'])} mapped={mapped} created={created} "
          f"already-done={already} refused={refused}")
    if apply and (mapped + created) > 0:
        print("APPLIED")
    return 0


def _run_undo_map(manifest_path: str) -> int:
    manifest = _load_merge_manifest(manifest_path)
    record_path = os.path.join(pa_home(), APPLIED_RECORD_NAME)
    try:
        with open(record_path, "r", encoding="utf-8") as fh:
            record = json.load(fh)
    except (OSError, ValueError) as exc:
        fail(f"no readable applied lane-merge record ({record_path}): {exc}")
    if (not isinstance(record, dict) or record.get("version") != 1
            or not isinstance(record.get("rows"), list)):
        fail(f"applied lane-merge record malformed ({record_path})")
    record_wave = record.get("wave")
    record_wave = record_wave if isinstance(record_wave, str) else ""
    names = {row["from_key"]: row["name"] for row in manifest["merges"]}
    lines: list[str] = []
    undone = kept = missing = 0
    registry_changed = False

    with topic_registry_lock():
        registry = _load_topic_registry_strict("lane-merge --undo-map")
        for row in record["rows"]:
            if not isinstance(row, dict) or not _valid_from_key(row.get("from_key")):
                continue
            from_key = row["from_key"]
            into = row.get("into")
            chat, stored, entry = _find_entry(registry, from_key)
            if stored is None:
                missing += 1
                lines.append(f"{from_key} -> missing")
                continue
            if row.get("created"):
                name = names.get(from_key, "")
                if _is_marker_row(entry, name, record_wave, into):
                    del chat[stored]
                    undone += 1
                    registry_changed = True
                    lines.append(f"{from_key} -> undone (marker row deleted)")
                else:
                    kept += 1
                    lines.append(f"{from_key} -> kept (marker row shape drifted)")
                continue
            existing = entry.get("merged_into") if isinstance(entry, dict) else None
            if existing is None:
                missing += 1
                lines.append(f"{from_key} -> missing")
            elif existing == into:
                del entry["merged_into"]
                undone += 1
                registry_changed = True
                lines.append(f"{from_key} -> undone")
            else:
                kept += 1
                lines.append(f"{from_key} -> kept (merged_into {existing!r} "
                             f"is not ours)")

        if registry_changed:
            _write_registry_locked(
                registry, os.path.join(pa_home(), "telegram-topic-names.json"))

    record["undoneAt"] = datetime.now(timezone.utc).isoformat()
    _write_json_atomic(record_path, record)
    for line in lines:
        print(line)
    print(f"undone={undone} kept={kept} missing={missing}")
    if registry_changed:
        print("UNDONE")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Re-home dead telegram registry topics to live pwa "
                    "successors (default DRY-RUN); --map/--undo-map run the "
                    "lane-librarian merge pass")
    parser.add_argument("--apply", action="store_true",
                        help="write the re-home / the --map stamps "
                             "(default: dry-run, no writes)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--map", metavar="MANIFEST",
                      help="stamp merged_into from a lane-librarian merge "
                           "manifest (default dry-run; --apply writes)")
    mode.add_argument("--undo-map", metavar="MANIFEST",
                      help="undo a previously applied --map (value-matched "
                           "stamp removal + shape-matched marker deletion)")
    args = parser.parse_args(argv)

    if args.map:
        return _run_map(apply=args.apply, manifest_path=args.map)
    if args.undo_map:
        return _run_undo_map(manifest_path=args.undo_map)

    path = os.path.join(pa_home(), "telegram-topic-names.json")
    lines: list[str] = []
    rehomed = merged = already = skipped_hidden = 0
    changed = False

    with topic_registry_lock():
        registry = _load_topic_registry_strict("re-home")
        chat0 = registry.get("0")
        if chat0 is None:
            chat0 = {}
        elif not isinstance(chat0, dict):
            fail("topics file malformed inside re-home: chat '0' is not an object")

        int_keys = []
        for thread_str in chat0:
            try:
                int_keys.append(int(thread_str))
            except (TypeError, ValueError):
                continue
        next_seq = max(int_keys) + 1 if int_keys else 0

        for chat_id, chat in registry.items():
            if chat_id == "0" or not isinstance(chat, dict):
                continue
            for thread_str, entry in list(chat.items()):
                old_key = f"{chat_id}_{thread_str}"
                if not _is_dead(entry):
                    continue
                dead_name = _entry_name(entry)
                succ, how = _find_successor(chat0, old_key, dead_name)
                is_hidden = not isinstance(entry, str) and bool(entry.get("hidden"))
                if succ is None:
                    if is_hidden:
                        # consolidation decision: respected, never un-hidden
                        skipped_hidden += 1
                        lines.append(f"{old_key} -> skipped-hidden ({dead_name})")
                        continue
                    new_key = f"0_{next_seq}"
                    next_seq += 1
                    rehomed += 1
                    lines.append(f"{old_key} -> {new_key} ({dead_name})")
                    if args.apply:
                        chat0[new_key[len("0_"):]] = _successor_row(entry, old_key)
                        _hide(chat, thread_str, entry)
                        changed = True
                elif how == "name":
                    merged += 1
                    lines.append(f"{old_key} -> merged-into 0_{succ} ({dead_name})")
                    if args.apply and not is_hidden:
                        _hide(chat, thread_str, entry)
                        changed = True
                else:  # link: an existing successor — already done
                    already += 1
                    lines.append(f"{old_key} -> 0_{succ} ({dead_name})")
                    if args.apply and not is_hidden:
                        _hide(chat, thread_str, entry)
                        changed = True

        if args.apply and changed:
            registry["0"] = chat0
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                json.dump(registry, fh, indent=2, ensure_ascii=False)
            os.replace(tmp, path)

    for line in lines:
        print(line)
    print(f"dead={rehomed + merged + already + skipped_hidden} rehomed={rehomed} "
          f"merged={merged} already-done={already} skipped-hidden={skipped_hidden}")
    if changed:
        print("APPLIED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
