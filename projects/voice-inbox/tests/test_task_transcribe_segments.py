#!/usr/bin/env python3
"""Per-slot transcripts: ``task_transcribe.py --segments-file`` (WP-A3).

The annotation voice comments arrive as ONE stitched WAV carrying one RIFF cue
point per voice slot. The pa side (voice-inbox-transcribe.ts) slices that WAV,
transcribes every slot on its own, and hands this script the per-slot texts
as a JSON list (``segments.json``) next to the joined transcript.

With that file present the write-back replaces the client's placeholder slot
lines ("🎙 your first recording") IN ORDER with the text of each slot, so a
transcript lands under the quote it is about. Without it — or with an
unusable one — the write-back is today's merge (the caption, a blank line and
the transcript), byte for byte, and never fails.

Fixtures are reused from ``test_worker_scripts`` (isolated per-test PA_HOME,
a ledger built from the REAL extracted TS schema), exactly like
``test_task_transcribe_caption.py``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import test_worker_scripts as tws

TASK_ID = "vi-" + "se" * 6
SPOKEN = "the joined slot texts"

HEADER = "Please address each of my comments below."

# The caption shape the client composes (buildAnnotationReplyText): the
# header, then one block per annotation, each carrying its voice slot line.
# CRLF is what the browser's multipart form sends (F5), so the caption under
# test arrives CRLF-separated.
CAPTION_CRLF = "\r\n".join([
    HEADER,
    "",
    'On "quote one": first comment',
    "🎙 your first recording",
    "",
    'On "quote two": second comment',
    "🎙 your second recording",
    "",
    'On "quote three": third comment',
    "🎙 your third recording",
])

# What the write-back must store for the three segments below: every slot
# line replaced in order, every other line intact, LF only.
EXPECTED_S1 = "\n".join([
    HEADER,
    "",
    'On "quote one": first comment',
    "🎙 alpha bravo",
    "",
    'On "quote two": second comment',
    "🎙 charlie delta",
    "",
    'On "quote three": third comment',
    "🎙 echo",
])

# Today's merge — the fallback for every unusable-segments case. Byte for byte
# what the script stored before --segments-file existed, caption bytes
# included (the legacy path never normalises CRLF).
LEGACY_MERGE = CAPTION_CRLF + "\n\n" + SPOKEN


def _voice_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request_text: str) -> Path:
    """A transcribing voice task whose request_text is exactly `request_text`."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=TASK_ID, source="voice", state="transcribing",
                  request_text=request_text)
    return db_path


def _segments_file(tmp_path: Path, payload: object) -> Path:
    """The JSON file the pa side writes (a list of per-slot strings)."""
    path = tmp_path / "segments.json"
    text = payload if isinstance(payload, str) else json.dumps(payload)
    path.write_text(text, encoding="utf-8")
    return path


def _write_back(tmp_path: Path, *extra: str):
    return tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, *extra, pa_home=tmp_path)


def _task_row(db_path: Path) -> dict:
    return tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))


# --- S1: the happy path — every slot line replaced in order --------------------


def test_each_slot_line_is_replaced_by_its_own_segment_in_order(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    segments = _segments_file(tmp_path, ["alpha bravo", "  charlie   delta \n", "echo"])

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == EXPECTED_S1
    assert task["transcript"] == SPOKEN  # immutable raw ASR, never the merged text
    assert task["state"] == "received"

    lines = task["request_text"].split("\n")
    assert [line for line in lines if line.startswith("🎙 ")] == [
        "🎙 alpha bravo", "🎙 charlie delta", "🎙 echo",
    ]
    # The lines that are NOT slot lines survive untouched.
    assert 'On "quote one": first comment' in lines
    assert 'On "quote two": second comment' in lines
    assert 'On "quote three": third comment' in lines
    assert lines[0] == HEADER
    # LF only: the CRLF caption never reaches the ledger.
    assert "\r" not in task["request_text"]
    assert proc.stderr == ""


# --- S2: a silent slot says so -----------------------------------------------


def test_a_blank_segment_becomes_the_nothing_audible_placeholder(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    segments = _segments_file(tmp_path, ["alpha", "", "   "])

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == "\n".join([
        HEADER,
        "",
        'On "quote one": first comment',
        "🎙 alpha",
        "",
        'On "quote two": second comment',
        "🎙 (nothing audible)",
        "",
        'On "quote three": third comment',
        "🎙 (nothing audible)",
    ])
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"


# --- S3: a count mismatch falls back to today's merge --------------------------


def test_a_segment_count_mismatch_falls_back_to_the_legacy_merge(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    segments = _segments_file(tmp_path, ["alpha bravo", "charlie delta"])  # 2 vs 3 slots

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == LEGACY_MERGE
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"
    assert "segment count mismatch" in proc.stderr


def test_segments_against_a_caption_without_slot_lines_fall_back(tmp_path, monkeypatch):
    """Three segments, zero slot lines: the legacy merge, not a silent rewrite."""
    db_path = _voice_case(tmp_path, monkeypatch, "Just a typed caption, no voice slots.")
    segments = _segments_file(tmp_path, ["alpha bravo", "charlie delta", "echo"])

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == "Just a typed caption, no voice slots." + "\n\n" + SPOKEN
    assert task["transcript"] == SPOKEN
    assert "segment count mismatch" in proc.stderr


# --- S4: an unusable segments file is a warning, never a failure --------------


def test_an_invalid_segments_file_falls_back_to_the_legacy_merge(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    segments = _segments_file(tmp_path, "{not json at all")

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == LEGACY_MERGE
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"
    # ONE warning line, and it says something.
    warning_lines = [line for line in proc.stderr.splitlines() if line.strip()]
    assert len(warning_lines) == 1, proc.stderr
    assert "segments" in warning_lines[0].lower()


def test_a_missing_segments_file_falls_back_to_the_legacy_merge(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    missing = tmp_path / "not-written.json"

    proc = _write_back(tmp_path, "--segments-file", str(missing))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == LEGACY_MERGE
    assert task["state"] == "received"
    assert len([line for line in proc.stderr.splitlines() if line.strip()]) == 1


def test_a_segments_file_with_a_non_string_item_falls_back(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    segments = _segments_file(tmp_path, ["alpha bravo", 42, "echo"])

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == LEGACY_MERGE
    assert task["state"] == "received"
    assert len([line for line in proc.stderr.splitlines() if line.strip()]) == 1


def test_a_segments_file_with_more_than_64_items_falls_back(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)
    segments = _segments_file(tmp_path, ["alpha bravo"] * 65)

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 0, proc.stderr

    task = _task_row(db_path)
    assert task["request_text"] == LEGACY_MERGE
    assert task["state"] == "received"
    assert len([line for line in proc.stderr.splitlines() if line.strip()]) == 1


def test_the_segments_file_is_read_before_the_ledger_is_opened(tmp_path, monkeypatch):
    """A bad segments file never touches the ledger: the warning is printed
    even when the ledger is missing (which is what refuses the write)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    segments = _segments_file(tmp_path, "not json")

    proc = _write_back(tmp_path, "--segments-file", str(segments))
    assert proc.returncode == 1, proc.stderr
    assert "segments" in proc.stderr.lower()
    assert tws.LEDGER_MISSING_MSG in proc.stdout
    assert not (tmp_path / "voice-inbox" / "ledger.sqlite").exists()


# --- S5: without --segments-file the write-back is byte-identical to today -----


def test_without_a_segments_file_the_write_back_is_unchanged(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION_CRLF)

    proc = _write_back(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert proc.stderr == ""

    task = _task_row(db_path)
    assert task["request_text"] == LEGACY_MERGE
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"

    payload = tws.out_json(proc)
    assert payload["ok"] is True
    assert payload["task_id"] == TASK_ID
    assert payload["state"] == "received"


def test_single_voice_slot_only_becomes_clean_transcript(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, "🎙 your first recording\r\n")

    proc = _write_back(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert proc.stderr == ""

    task = _task_row(db_path)
    assert task["request_text"] == SPOKEN
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"


def test_single_voice_slot_with_text_replaces_slot_line_cleanly(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, "Here is the issue:\r\n\r\n🎙 your first recording")

    proc = _write_back(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert proc.stderr == ""

    task = _task_row(db_path)
    assert task["request_text"] == f"Here is the issue:\n\n🎙 {SPOKEN}"
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"


# --- the flag's own contract --------------------------------------------------


def test_segments_file_with_fail_is_an_argument_error(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    segments = _segments_file(tmp_path, ["alpha bravo"])

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID, "--fail",
                           "--reason", "the recording failed",
                           "--segments-file", str(segments), pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    assert "--segments-file is only valid with --transcript" in proc.stderr
    assert not (tmp_path / "voice-inbox" / "ledger.sqlite").exists()


def test_segments_file_without_transcript_is_an_argument_error(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    segments = _segments_file(tmp_path, ["alpha bravo"])

    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                           "--segments-file", str(segments), pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    assert not (tmp_path / "voice-inbox" / "ledger.sqlite").exists()
