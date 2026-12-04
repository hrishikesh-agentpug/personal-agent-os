#!/usr/bin/env python3
"""Segmented path joins the dictation-cleanup rail (NN1 WP-C).

Before NN1, the ``--segments-file`` slot loop delivered raw slot text while
the legacy path cleaned its transcript via ``cleanup_transcript_via_cli``.
WP-C wires the segmented slot loop through the same best-effort call (ANY
CLI failure returns the raw slot text by that function's own contract),
while the ``transcript`` column keeps the immutable raw ASR.

NOTE on the single-slot ``elif caption:`` fallback: the brief claimed that
path applies NO cleanup, but the code already does — that branch only runs
when ``segments is None``, and the top-level ``if segments is None:`` block
has cleaned ``transcript`` before the fallback joins it. The fallback tests
below pin that inherited rail (unchanged by WP-C); a second call there
would double-clean, so WP-C correctly adds none.

Pattern mirrored from ``test_task_transcribe_cleanup.py``: the REAL script
runs as a subprocess via the ``test_worker_scripts`` helpers against a
ledger built from the REAL extracted TS schema, with ``DICTATION_CLEANUP_CLI``
pointing at ``tests/fixtures/nn_stub.cjs`` (uppercases, preserves empty) —
or at a nonexistent path for the fail-open case.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_worker_scripts as tws

TASK_ID = "vi-" + "nn" * 6
SPOKEN = "the joined slot texts"
STUB_CLI = str(Path(__file__).parent / "fixtures" / "nn_stub.cjs")
NO_CLI = "/nonexistent/path/cleanup.js"

HEADER = "Please address each of my comments below."

CAPTION_CRLF = "\r\n".join([
    HEADER,
    "",
    'On "quote one": first comment',
    "🎙 your first recording",
    "",
    'On "quote two": second comment',
    "🎙 your second recording",
])

SEGMENTS = ["alpha bravo", "charlie delta"]


def _voice_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request_text: str) -> Path:
    """A transcribing voice task whose request_text is exactly `request_text`."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=TASK_ID, source="voice", state="transcribing",
                  request_text=request_text)
    return db_path


def _segments_file(tmp_path: Path, payload: object) -> Path:
    path = tmp_path / "segments.json"
    path.write_text(payload if isinstance(payload, str) else json.dumps(payload),
                    encoding="utf-8")
    return path


def _task_row(db_path: Path) -> dict:
    return tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))


# --- segmented slots route through the cleanup call ----------------------------


def test_each_segment_slot_is_cleaned_and_other_lines_survive(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    monkeypatch.setenv("DICTATION_CLEANUP_CLI", STUB_CLI)
    segments = _segments_file(tmp_path, SEGMENTS)

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, "--segments-file", str(segments),
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    # Every slot line went through the stub (uppercased), in order; the
    # caption's non-slot lines (header, quotes) survive untouched.
    assert task["request_text"] == "\n".join([
        HEADER,
        "",
        'On "quote one": first comment',
        "🎙 ALPHA BRAVO",
        "",
        'On "quote two": second comment',
        "🎙 CHARLIE DELTA",
    ])
    assert task["transcript"] == SPOKEN  # immutable raw ASR
    assert task["state"] == "received"
    # The stub's note is surfaced on stderr, one `cleanup:` line per slot,
    # exactly like the legacy path prints its note.
    cleanup_lines = [line for line in proc.stderr.splitlines() if line.startswith("cleanup: ")]
    assert len(cleanup_lines) == len(SEGMENTS), proc.stderr


def test_a_blank_segment_stays_nothing_audible_with_cleanup_wired(tmp_path, monkeypatch):
    """Emptiness is judged AFTER the cleanup call: the stub preserves an empty
    text (the real CLI's best-effort contract returns raw for an empty clean
    too), so a silent slot still says (nothing audible) with the rail wired."""
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    monkeypatch.setenv("DICTATION_CLEANUP_CLI", STUB_CLI)
    segments = _segments_file(tmp_path, ["alpha", ""])

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, "--segments-file", str(segments),
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    lines = task["request_text"].split("\n")
    assert lines[3] == "🎙 ALPHA"
    assert lines[6] == "🎙 (nothing audible)"
    assert task["transcript"] == SPOKEN


def test_cleanup_cli_failure_leaves_segment_slots_raw(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    monkeypatch.setenv("DICTATION_CLEANUP_CLI", NO_CLI)
    segments = _segments_file(tmp_path, SEGMENTS)

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, "--segments-file", str(segments),
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    # Fail-open: raw slot text, byte for byte the pre-NN1 behavior.
    assert task["request_text"] == "\n".join([
        HEADER,
        "",
        'On "quote one": first comment',
        "🎙 alpha bravo",
        "",
        'On "quote two": second comment',
        "🎙 charlie delta",
    ])
    assert task["transcript"] == SPOKEN
    assert proc.stderr == ""  # no cleanup note on the fail-open path


# --- the single-slot fallback inherits the existing rail (no second call) ------
# The brief's premise that this branch applies NO cleanup is wrong: it runs
# only when segments is None, and the top-level cleanup has already run on the
# transcript by then. These pins hold WP-C to "no double clean".


def test_single_slot_fallback_is_cleaned_exactly_once(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, "Here is the issue:\r\n\r\n🎙 your first recording")
    monkeypatch.setenv("DICTATION_CLEANUP_CLI", STUB_CLI)

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    # UPPERCASED once, not twice — a second cleanup call here would yield
    # an unchanged second pass today but is a wasted model call and a
    # compounding risk for a non-idempotent cleaner.
    assert task["request_text"] == f"Here is the issue:\n\n🎙 {SPOKEN.upper()}"
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"
    assert len([line for line in proc.stderr.splitlines()
                if line.startswith("cleanup: ")]) == 1, proc.stderr


def test_single_slot_fallback_cleanup_failure_leaves_raw(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, "🎙 your first recording\r\n")
    monkeypatch.setenv("DICTATION_CLEANUP_CLI", NO_CLI)

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == SPOKEN  # raw verbatim
    assert task["transcript"] == SPOKEN
    assert proc.stderr == ""


# --- the shared ledger helper block is still byte-identical across five --------


def test_shared_ledger_helper_block_still_byte_identical():
    """NN1 WP-C edited task_transcribe.py; the shared block (pinned by
    test_worker_scripts) must be untouched. Uses tws's own shared_block()
    extractor against all five scripts."""
    blocks = {name: tws.shared_block(name) for name in tws.SCRIPT_NAMES}
    assert len(set(blocks.values())) == 1, (
        "shared ledger helper block diverged across scripts: "
        + ", ".join(sorted(blocks)))


def test_wp_c_rail_call_sits_outside_the_shared_block():
    """Non-vacuity guard for the byte-identity test above: the segmented slot
    loop must carry the WP-C rail call, it must sit OUTSIDE the shared block,
    and the legacy top-level call must still exist (an accidental revert into
    equality must fail, not pass)."""
    text = (tws.SCRIPTS / "task_transcribe.py").read_text(encoding="utf-8")
    block = tws.shared_block("task_transcribe.py")
    outside = text.replace(block, "")
    assert outside.count("cleanup_transcript_via_cli(text)") == 1  # segmented slot loop
    assert outside.count("cleanup_transcript_via_cli(transcript)") == 1  # legacy top level
    assert "cleanup_transcript_via_cli" not in block
