#!/usr/bin/env python3
"""Router-decline logging (2026-10-16, backlog P3): the row records WHY the
routing brain produced no judgment.

The contract, end to end through the REAL route_task.py against the REAL
extracted TS schema:

  ``route_task.py --router-decline <cause>`` records the cause on
  ``tasks.router_decline`` (schema v21) in the SAME transition that writes
  routing_reason — one row, never half-recorded. No flag → NULL (the normal
  judged placement). An out-of-vocabulary cause is refused at the argv gate.
  The cause is never valid with --self-reroute (a moved task carries its
  original judgment history, never a new decline).

Fixtures are reused from ``test_worker_scripts`` (isolated per-test PA_HOME,
PA_NOTIFY_DISABLED=1, real producer output). The python vocabulary mirrors
pa's ROUTING_DECLINE_CAUSES byte-identically — pinned here against the pa
source.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

import test_worker_scripts as tws

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

REPO_ROOT = Path(__file__).resolve().parents[3]
PA_VOCAB_RE = re.compile(r"ROUTING_DECLINE_CAUSES = \[([^\]]*)\]", re.MULTILINE)


def _pa_vocabulary() -> list[str]:
    """The closed vocabulary, read from the pa producer source (sync-twin)."""
    src = (REPO_ROOT / "pa" / "src" / "lib" / "routing-provenance.ts").read_text(encoding="utf-8")
    m = PA_VOCAB_RE.search(src)
    assert m, "ROUTING_DECLINE_CAUSES not found in routing-provenance.ts"
    return re.findall(r"'([a-z-]+)'", m.group(1))


def test_router_decline_vocabulary_matches_pa_byte_identically() -> None:
    """The two vocabularies must never drift — argv choices come from this list."""
    import route_task  # noqa: PLC0415 — the real producer module (scripts/ on sys.path)

    assert route_task.ROUTER_DECLINE_CAUSES == _pa_vocabulary()
    assert route_task.ROUTER_DECLINE_CAUSES == [
        "timeout", "schema-reject", "below-confidence", "unavailable",
    ]


def test_route_with_decline_records_the_cause_on_the_row(tmp_path, monkeypatch) -> None:
    """--router-decline timeout → tasks.router_decline = 'timeout', same row."""
    db_path = tws.make_case(tmp_path, monkeypatch)

    routed = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "placed by the floor", "--router-decline", "timeout",
        pa_home=tmp_path,
    )
    assert routed.returncode == 0, routed.stderr
    assert tws.out_json(routed)["state"] == "routed"

    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["router_decline"] == "timeout"
    assert task["routing_reason"] == "placed by the floor"
    assert task["routed_to"] == tws.TOPIC_KEY


def test_route_without_decline_leaves_the_column_null(tmp_path, monkeypatch) -> None:
    """A judged placement writes no decline — the column stays NULL."""
    db_path = tws.make_case(tmp_path, monkeypatch)

    routed = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "the brain placed this",
        pa_home=tmp_path,
    )
    assert routed.returncode == 0, routed.stderr

    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["router_decline"] is None


def test_router_decline_out_of_vocabulary_is_refused(tmp_path, monkeypatch) -> None:
    """An unknown cause never reaches the ledger — the argv gate refuses it."""
    tws.make_case(tmp_path, monkeypatch)

    routed = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "x", "--router-decline", "because",
        pa_home=tmp_path,
    )
    assert routed.returncode == 2, routed.stderr
    assert "invalid choice" in routed.stderr


def test_router_decline_never_combines_with_self_reroute(tmp_path, monkeypatch) -> None:
    """A moved task carries its own history; the flag is refused outright."""
    tws.make_case(tmp_path, monkeypatch)

    moved = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "moved", "--self-reroute", "--router-decline", "timeout",
        pa_home=tmp_path,
    )
    assert moved.returncode == 2, moved.stderr
    assert "--router-decline" in moved.stderr
