#!/usr/bin/env python3
"""`route_task.py --channel pwa --create-topic` under `topics.mint_policy:
fixed` (WP-0A, unified-routing-brain phase 0): a fixed policy refuses to mint
a new pwa lane — it reuses a same-name existing lane, and otherwise files to
the caller's `--topic` bucket with the S9 reason and a chat-0 `area_proposed`
skip (D5). `mint_policy: open` is unaffected (P3 guard).

Reuses the shared harness from test_worker_scripts.py, same convention as
test_channel_mint.py.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

from test_worker_scripts import (  # noqa: E402
    TASK_ID,
    fetch_one,
    make_case,
    out_json,
    run_script,
)

MINT_NAME = "Personal Kanban"


def _seed_inbox_registry(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        "0": {"0": {"name": "Inbox", "channel": "pwa"}},
    }), encoding="utf-8")


def _create_topic_pwa(pa_home: Path, name: str = MINT_NAME):
    return run_script(
        "route_task.py", "--task", TASK_ID, "--topic", "0_0", "--reason", "r",
        "--create-topic", "--topic-name", name, "--channel", "pwa",
        pa_home=pa_home)


# --- P1: no config (fixed, the default) — refuses the mint, files to bucket ---


def test_fixed_policy_refuses_mint_and_files_to_bucket(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, topics=False)
    _seed_inbox_registry(tmp_path)

    proc = _create_topic_pwa(tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["routed_to"] == "0_0"

    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"] == {"0": {"name": "Inbox", "channel": "pwa"}}  # no new key minted

    task = fetch_one(db_path, "SELECT routing_reason FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert "mint policy fixed: filed to bucket (proposed area: Personal Kanban)" \
        in task["routing_reason"]
    assert "area_proposed skipped" not in proc.stderr  # phase D: the proposal lands on consolidation's bucket key (0_0 here)


# --- P2: a matching existing lane is reused (read-only) -----------------------


def test_fixed_policy_reuses_existing_same_name_lane(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, topics=False)
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {"0": {"name": "Inbox", "channel": "pwa"},
              "3": {"name": MINT_NAME, "channel": "pwa"}},
    }), encoding="utf-8")

    proc = _create_topic_pwa(tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["routed_to"] == "0_3"

    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry["0"].keys()) == {"0", "3"}  # no new key


# --- P3: `mint_policy: open` mints exactly as today (regression guard) -------


def test_open_mint_policy_still_mints(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, topics=False)
    _seed_inbox_registry(tmp_path)
    (tmp_path / "config.yaml").write_text(
        "topics:\n  mint_policy: open\n", encoding="utf-8")

    proc = _create_topic_pwa(tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["routed_to"] == "0_1"

    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry["0"].keys()) == {"0", "1"}
    assert registry["0"]["1"]["name"] == MINT_NAME
