#!/usr/bin/env python3
"""
Merge fragmented voice inbox threads back into their parent conversations.

Usage:
  python projects/voice-inbox/scripts/merge_fragmented_threads.py [--dry-run | --apply]
"""

import argparse
import datetime
import json
import os
import shutil
import sqlite3
import sys

# Fragmented conversation ID -> Target parent conversation ID
MERGE_MAP = {
    # Settings sidebar & models page
    "vi-d3a829095e4a": "vi-3780a5ad2838",
    "vi-e698215bd527": "vi-3780a5ad2838",
    "vi-c6a723b923e7": "vi-3780a5ad2838",

    # Service enquiry decision & review strategy
    "vi-8a14a455af3a": "vi-cf5bb954252e",
    "vi-72254789fd30": "vi-cf5bb954252e",
    "vi-1b8359ad4ab8": "vi-cf5bb954252e",
    "vi-b92102200c04": "vi-cf5bb954252e",

    # Unified Composer for Voice, Text & Media
    "vi-51353a6fe9a3": "vi-cea8f9452686",
    "vi-cfcceb02545c": "vi-cea8f9452686",
}

def main():
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description="Merge fragmented threads into parent conversations.")
    parser.add_argument("--apply", action="store_true", help="Apply the changes (default is dry-run)")
    args = parser.parse_args()

    db_path = os.path.expanduser("~/.pa/voice-inbox/ledger.sqlite")
    if not os.path.exists(db_path):
        print(f"Error: ledger database not found at {db_path}", file=sys.stderr)
        sys.exit(1)

    conn = sqlite3.connect(db_path)
    c = conn.cursor()

    print(f"=== Plan to merge fragmented conversations (apply={args.apply}) ===")
    all_moved_tasks = []

    for child_conv_id, parent_conv_id in MERGE_MAP.items():
        # Get child conversation info
        c.execute("SELECT title, updated_at FROM conversation_meta WHERE conversation_id = ?", (child_conv_id,))
        child_meta = c.fetchone()
        child_title = child_meta[0] if child_meta else "No title"

        # Get parent conversation info
        c.execute("SELECT title, updated_at FROM conversation_meta WHERE conversation_id = ?", (parent_conv_id,))
        parent_meta = c.fetchone()
        parent_title = parent_meta[0] if parent_meta else "No title"

        # Get tasks under child conversation
        c.execute("SELECT task_id, request_text, created_at, state FROM tasks WHERE conversation_id = ? ORDER BY created_at ASC", (child_conv_id,))
        child_tasks = c.fetchall()

        print(f"\n[Merge] {child_conv_id} -> {parent_conv_id}")
        print(f"  Child  Title: {child_title} ({len(child_tasks)} tasks)")
        print(f"  Parent Title: {parent_title}")
        for t in child_tasks:
            req_snippet = (t[1][:70] + "...") if t[1] else "None"
            req_snippet = req_snippet.replace("\n", " ")
            print(f"    - Task {t[0]} [{t[3]}]: {req_snippet}")
            all_moved_tasks.append((t[0], child_conv_id, parent_conv_id))

    if not args.apply:
        print("\nDry-run complete. Run with --apply to execute.")
        conn.close()
        return

    # Backup the database
    backup_dir = os.path.expanduser("~/.pa/voice-inbox/backups")
    os.makedirs(backup_dir, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_path = os.path.join(backup_dir, f"ledger.backup-{stamp}-pre-thread-merge.sqlite")
    shutil.copy2(db_path, backup_path)
    print(f"\n[+] Created database backup: {backup_path}")

    # Perform updates in a transaction
    try:
        c.execute("BEGIN IMMEDIATE")

        for child_conv_id, parent_conv_id in MERGE_MAP.items():
            # Update tasks
            c.execute("UPDATE tasks SET conversation_id = ?, updated_at = updated_at WHERE conversation_id = ?",
                      (parent_conv_id, child_conv_id))
            moved_count = c.rowcount

            # Delete the orphaned conversation_meta row
            c.execute("DELETE FROM conversation_meta WHERE conversation_id = ?", (child_conv_id,))

            # Update parent conversation_meta updated_at to the max task updated_at
            c.execute("""
                UPDATE conversation_meta 
                SET updated_at = (SELECT max(updated_at) FROM tasks WHERE conversation_id = ?)
                WHERE conversation_id = ?
            """, (parent_conv_id, parent_conv_id))

            print(f"[+] Merged {child_conv_id} ({moved_count} tasks) into {parent_conv_id}")

        conn.commit()
        print("[+] Ledger updates committed successfully.")
    except Exception as e:
        conn.rollback()
        print(f"[-] Database transaction failed and was rolled back: {e}", file=sys.stderr)
        conn.close()
        sys.exit(1)
    finally:
        conn.close()

    # Update lane-threads/0_0.json so pickLaneIncumbent links to the parent
    lane_thread_path = os.path.expanduser("~/.pa/voice-inbox/lane-threads/0_0.json")
    if os.path.exists(lane_thread_path):
        try:
            with open(lane_thread_path, "r", encoding="utf-8") as f:
                lane_data = json.load(f)

            # Build map of moved task -> parent_conv_id
            task_to_parent = {t[0]: t[2] for t in all_moved_tasks}
            modified = False

            # In lane_data, each turn t-xxx has voiceTaskIds
            for turn_key, turn_val in lane_data.items():
                if isinstance(turn_val, dict) and "voiceTaskIds" in turn_val:
                    vt = turn_val.get("voiceTaskIds", [])
                    # If this turn has one of the moved tasks, record it
                    for tid in vt:
                        if tid in task_to_parent:
                            print(f"[i] Lane turn {turn_key} (n={turn_val.get('n')}) references moved task {tid}")

            # Also ensure the latest turn of each parent has voiceTaskIds containing the moved tasks
            # so that future turn continuation finds the incumbent
            for parent_conv_id in set(MERGE_MAP.values()):
                # Get all tasks now under this parent
                p_conn = sqlite3.connect(db_path)
                p_tasks = [r[0] for r in p_conn.cursor().execute("SELECT task_id FROM tasks WHERE conversation_id = ?", (parent_conv_id,)).fetchall()]
                p_conn.close()

                # Find the highest turn in lane_data referencing any of these tasks
                best_turn_key = None
                best_n = -1
                for turn_key, turn_val in lane_data.items():
                    if isinstance(turn_val, dict):
                        vt = set(turn_val.get("voiceTaskIds", []))
                        if any(tid in vt for tid in p_tasks):
                            n = turn_val.get("n", 0)
                            if n > best_n:
                                best_n = n
                                best_turn_key = turn_key

                if best_turn_key:
                    # Union all tasks into this turn's voiceTaskIds
                    existing_vt = lane_data[best_turn_key].get("voiceTaskIds", [])
                    union_vt = list(dict.fromkeys(existing_vt + p_tasks))
                    if union_vt != existing_vt:
                        lane_data[best_turn_key]["voiceTaskIds"] = union_vt
                        modified = True
                        print(f"[+] Updated {best_turn_key} (n={best_n}) voiceTaskIds to union {len(union_vt)} tasks for {parent_conv_id}")

            if modified:
                tmp_path = lane_thread_path + ".tmp"
                with open(tmp_path, "w", encoding="utf-8") as f:
                    json.dump(lane_data, f, indent=2)
                os.replace(tmp_path, lane_thread_path)
                print(f"[+] Successfully updated {lane_thread_path}")
        except Exception as e:
            print(f"[!] Warning: failed to update lane-threads: {e}", file=sys.stderr)

    print("\nMerge complete! Refresh the voice inbox PWA to see the unified threads.")

if __name__ == "__main__":
    main()
