#!/usr/bin/env python3
"""Serving-hop provenance at completion (2026-11-12) — the live repro
vi-739abf35d312 (conv vi-f0ed8aa4344c, 2026-11-12 07:05-07:38).

The chain kilo -> devin -> opencode -> zclaude/glm-5.3[1m] high. The zclaude
hop's start stamp correctly advanced the ROW (worker_dispatch_id
d-zclaude-..., cli zclaude, model glm-5.3[1m], effort high) at 07:34. Four
minutes later the leaked opencode process (it survived the runner's
failover-kill as a harvest-window orphan) finished its work and closed the
task with ITS OWN env: PA_WORKER_CLI=opencode, no model, no effort. The
completion stamp in task_complete.py overwrote the serving hop's provenance
with the stale caller's: the PWA chip showed "answered by opencode" with no
model while the serving hop was zclaude.

Invariant (P2 backlog fragment 20261112-074527-86e1e6): after a turn closes,
worker_cli/worker_model/worker_effort must describe the SERVING hop (the last
worker_switch entry / the newest hop identity the row carries), never a stale
mid-chain hop. A NULL-model mid-chain hop must never mask a later serving hop.

Fixtures reuse test_worker_scripts conventions (isolated PA_HOME per test,
REAL task_telemetry.py subprocesses for the hop stamps -- real producer
output, real task_complete.py close).
"""

from __future__ import annotations

import json
import sqlite3

import test_worker_scripts as tws

ANSWER = "The proforma fields were confirmed on all four showcase projects."
SHORT = "Confirmed on all four forms; the guide section was re-checked today."

RESOURCE = "topic--1000000000000_20670-th60"

# The live repro's chain, hop for hop (cli, dispatch, model, effort). opencode
# ran UNPINNED -- its hop env carried no model/effort (the NULL-model
# mid-chain hop of the invariant).
CHAIN = [
    ("kilo", "aa1100000001", "kilo/nvidia/nemotron-3-ultra-550b-a55b:free", "high"),
    ("devin", "bb2200000002", "claude-fable-5-2-high", None),
    ("opencode", "cc3300000003", None, None),
    ("zclaude", "dd4400000004", "glm-5.3[1m]", "high"),
]

KILO = CHAIN[0]
DEVIN = CHAIN[1]
OPENCODE = CHAIN[2]
ZCLAUDE = CHAIN[3]


def _hop_env(cli, dispatch, model, effort):
    env = {
        "PA_WORKER_RESOURCE": RESOURCE,
        "PA_WORKER_DISPATCH_ID": dispatch,
        "PA_WORKER_CLI": cli,
    }
    if model:
        env["PA_WORKER_MODEL"] = model
    if effort:
        env["PA_WORKER_EFFORT"] = effort
    return env


def _run_hop_start(tmp_path, cli, dispatch, model, effort):
    """One real task_telemetry.py start -- the deterministic stamp the lane
    hook / the worker itself writes at each hop's `starting` phase."""
    proc = tws.run_script(
        "task_telemetry.py", "start", "--task", tws.TASK_ID,
        pa_home=tmp_path, extra_env=_hop_env(cli, dispatch, model, effort),
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr


def _run_chain(tmp_path):
    for hop in CHAIN:
        _run_hop_start(tmp_path, *hop)


def _row(db_path):
    return tws.fetch_one(
        db_path,
        "SELECT state, result_summary, worker_cli, worker_model, worker_effort,"
        " worker_dispatch_id, worker_resource FROM tasks WHERE task_id = ?",
        (tws.TASK_ID,),
    )


def _null_row_identity(db_path):
    """Direct UPDATE mirroring the seeding convention of
    test_task_complete_routing_receipt.py: the 'row never stamped' shape,
    which the real stamp path can no longer produce once the hop stamps run."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET worker_cli = NULL, worker_model = NULL,"
            " worker_effort = NULL, worker_dispatch_id = NULL WHERE task_id = ?",
            (tws.TASK_ID,))
    conn.close()


# ---------------------------------------------------------------------------
# 1. The repro: a stale mid-chain hop closes AFTER a later serving hop has
#    stamped the row -- the serving hop's provenance must survive.
# ---------------------------------------------------------------------------

def test_stale_midchain_close_keeps_serving_hop_provenance(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    _run_chain(tmp_path)

    # Sanity: the row names the serving hop after the full chain.
    row = _row(db_path)
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "zclaude", "glm-5.3[1m]", "high"), row

    # The opencode orphan (hop 3 of 4) closes the task with its own env.
    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env=_hop_env(*OPENCODE),
    )
    assert done.returncode == 0, done.stdout + done.stderr

    row = _row(db_path)
    # The answer text lands (the stale hop DID produce this text)...
    assert row["state"] == "done"
    assert row["result_summary"] == ANSWER
    # ...but the provenance stays the serving hop's -- a stale mid-chain hop's
    # env must never mask the later serving hop.
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "zclaude", "glm-5.3[1m]", "high"), row
    assert row["worker_dispatch_id"] == ZCLAUDE[1], row
    # Audit truth is kept: WHO closed is still recorded on the outcome event.
    audit = tws.fetch_one(
        db_path,
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed'"
        " ORDER BY event_id DESC LIMIT 1",
        (tws.TASK_ID,),
    )
    assert json.loads(audit["payload_json"]).get("closed_by_dispatch") == OPENCODE[1]


def test_stale_close_keeps_serving_hop_even_when_serving_model_is_null(tmp_path, monkeypatch):
    """The serving hop stamped a NULL model (ran unpinned) -- a stale mid-chain
    hop's completion must still keep the serving hop's identity, including its
    honest NULL, rather than backfilling the stale caller's env."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    _run_hop_start(tmp_path, *KILO)
    _run_hop_start(tmp_path, *DEVIN)
    _run_hop_start(tmp_path, *OPENCODE)
    serving = ("zclaude", "ee5500000005", None, None)
    _run_hop_start(tmp_path, *serving)

    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env=_hop_env(*OPENCODE),
    )
    assert done.returncode == 0, done.stdout + done.stderr

    row = _row(db_path)
    assert row["state"] == "done"
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "zclaude", None, None), row


def test_later_hop_close_wins_when_row_still_names_an_earlier_hop(tmp_path, monkeypatch):
    """'A different hop still wins': the completing caller is the NEWEST known
    hop (its env cli has no event history yet -- its start stamp never landed)
    while the row still names the earlier hop. The caller's env provenance
    must overwrite the earlier hop's."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    _run_hop_start(tmp_path, *KILO)

    later_hop = ("zclaude", "ff6600000006", "glm-5.3[1m]", "high")
    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env=_hop_env(*later_hop),
    )
    assert done.returncode == 0, done.stdout + done.stderr

    row = _row(db_path)
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "zclaude", "glm-5.3[1m]", "high"), row


def test_same_hop_close_keeps_the_stored_served_model(tmp_path, monkeypatch):
    """WP-2b unchanged: the serving hop closes with its OWN dispatch -- a
    stored non-NULL served model (the WP-7 served-model stamp) survives the
    completion's env pin-or-NULL; cli/effort take the caller's env."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    _run_hop_start(tmp_path, *ZCLAUDE)

    # The serving hop's run reported its served model (the WP-7 hook).
    served = tws.run_script(
        "task_telemetry.py", "served-model", "--task", tws.TASK_ID,
        "--model", "glm-5.3[1m]",
        pa_home=tmp_path, extra_env=_hop_env(*ZCLAUDE),
    )
    assert served.returncode == 0, served.stdout + served.stderr

    # The serving hop closes with its own env pin-or-NULL (no model env).
    closer_env = _hop_env(*ZCLAUDE)
    closer_env.pop("PA_WORKER_MODEL")
    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env=closer_env,
    )
    assert done.returncode == 0, done.stdout + done.stderr

    row = _row(db_path)
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "zclaude", "glm-5.3[1m]", "high"), row


def test_no_dispatch_env_failopen_stamps_the_callers_env(tmp_path, monkeypatch):
    """Fail-open: a caller with PA_WORKER_CLI but NO dispatch identity (no way
    to prove staleness) keeps today's env-wins behavior."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    _run_chain(tmp_path)

    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": RESOURCE, "PA_WORKER_CLI": "opencode",
                   "PA_WORKER_DISPATCH_ID": None},
    )
    assert done.returncode == 0, done.stdout + done.stderr

    row = _row(db_path)
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "opencode", None, None), row


def test_untracked_caller_with_no_row_stamp_wins(tmp_path, monkeypatch):
    """A caller whose cli has no event history completing a row that was never
    stamped: env wins -- nothing to protect."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    _run_hop_start(tmp_path, *KILO)
    _null_row_identity(db_path)

    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env=_hop_env(*ZCLAUDE),
    )
    assert done.returncode == 0, done.stdout + done.stderr

    row = _row(db_path)
    assert (row["worker_cli"], row["worker_model"], row["worker_effort"]) == (
        "zclaude", "glm-5.3[1m]", "high"), row
