#!/usr/bin/env python3
"""get_threads_and_queue() sums the app lanes' thread store
(``voice-inbox/lane-threads/``) ONLY, since the 2026-11-18 strays wave: the
telegram-keyed ``topic-threads/`` store is FROZEN (bot excised 2026-11-15) and
its dead records no longer feed the system-status counts.

Before that wave both stores were summed (unified routing brain phase D, when
the bot's topic records were live); before phase D only ``topic-threads/`` was
read, so an app-lane record was structurally invisible to the system-status
block.
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))

import system_status  # noqa: E402


def _write(path, registry):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(registry, fh)


def test_frozen_telegram_store_is_not_counted(tmp_path, monkeypatch):
    """A frozen telegram topic record is INVISIBLE to the counts; an app-lane
    queued record counts and attributes to its own lane key."""
    _write(
        str(tmp_path / "topic-threads" / "-1001234567890_5001.json"),
        {"t-1": {"id": "t-1", "status": "running", "title": "a"}},
    )
    _write(
        str(tmp_path / "voice-inbox" / "lane-threads" / "0_5.json"),
        {"t-2": {"id": "t-2", "status": "queued", "title": "b"}},
    )
    monkeypatch.setattr(system_status, "PA_HOME", str(tmp_path))

    totals = system_status.get_threads_and_queue()

    assert totals["running"] == [], "the frozen telegram running record must not surface"
    assert len(totals["queued"]) == 1
    assert totals["queued"][0]["topic"] == "0_5"
    assert totals["active_topic_count"] == 1
    assert totals["by_status"] == {"queued": 1}
    assert totals["total_topic_count"] == 1

def test_process_health_ignores_the_retired_bot_lock(tmp_path, monkeypatch):
    """The retired bot's stale lock file must not surface: health reports only
    the catch-up loop (a pid-reused stranger would read as a live bot)."""
    (tmp_path / "telegram-bot.lock").write_text(str(os.getpid()), encoding="utf-8")
    monkeypatch.setattr(system_status, "PA_HOME", str(tmp_path))

    health = system_status.get_process_health()

    assert set(health) == {"catchup_pid", "catchup_alive"}
