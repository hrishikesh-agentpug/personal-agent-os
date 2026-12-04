#!/usr/bin/env python3
"""Voice with caption: the typed text part that rides WITH the audio.

Two ends of one contract:

  * ``POST /api/v1/tasks`` stores the caption (not the transcribing placeholder)
    as request_text when a text part arrives alongside the audio part;
  * ``task_transcribe.py`` then APPENDS the spoken words after the caption
    (blank-line join), leaving ``transcript`` as the immutable raw ASR.

The write-back's three cases, each with its own temp ledger: a real caption
keeps its words and gains the transcript, the ``(voice recording)`` placeholder
(what a voice-only task stores) is replaced by the transcript, and an empty
request text becomes the transcript alone.

Fixtures are reused from ``test_worker_scripts`` (isolated per-test PA_HOME,
PA_NOTIFY_DISABLED=1, a ledger built from the REAL extracted TS schema).
"""

from __future__ import annotations

from pathlib import Path

import pytest

import test_worker_scripts as tws

TASK_ID = "vi-" + "ca" * 6
VOICE_PLACEHOLDER = "(voice recording)"
SPOKEN = "spoken words"
CAPTION = "Check the plot again"


def _voice_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request_text: str) -> Path:
    """A transcribing voice task whose request_text is exactly `request_text`."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=TASK_ID, source="voice", state="transcribing",
                  request_text=request_text)
    return db_path


def _write_back(db_path: Path, tmp_path: Path) -> dict:
    proc = tws.run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", SPOKEN, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    return tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))


def test_caption_is_kept_and_the_transcript_is_appended_after_it(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, CAPTION)
    task = _write_back(db_path, tmp_path)
    assert task["request_text"] == f"{CAPTION}\n\n{SPOKEN}"
    assert task["transcript"] == SPOKEN  # immutable raw ASR, never the merged text
    assert task["state"] == "received"


def test_placeholder_request_text_becomes_the_transcript_alone(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, VOICE_PLACEHOLDER)
    task = _write_back(db_path, tmp_path)
    assert task["request_text"] == SPOKEN
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"


def test_empty_request_text_becomes_the_transcript_alone(tmp_path, monkeypatch):
    db_path = _voice_case(tmp_path, monkeypatch, "")
    task = _write_back(db_path, tmp_path)
    assert task["request_text"] == SPOKEN
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"