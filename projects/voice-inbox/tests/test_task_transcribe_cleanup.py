#!/usr/bin/env python3
"""Tests for the dictation cleanup hook in task_transcribe.py (2026-11-05)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

# Add the project root to path to import test_worker_scripts
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_worker_scripts as tws

TASK_ID = "vi-" + "cl" * 6
SPOKEN = "so um today we um tested the bubble"
EXPECTED_CLEANED = "K: " + SPOKEN


def _voice_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request_text: str) -> Path:
    """A transcribing voice task whose request_text is exactly `request_text`."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=TASK_ID, source="voice", state="transcribing",
                  request_text=request_text)
    return db_path


def _write_back(db_path: Path, tmp_path: Path, env: dict | None = None, monkeypatch: pytest.MonkeyPatch | None = None) -> dict:
    """Run task_transcribe.py and return the task row."""
    cmd = ["task_transcribe.py", "--task", TASK_ID, "--transcript", SPOKEN]
    if env:
        mp = monkeypatch or pytest.MonkeyPatch()
        for k, v in env.items():
            mp.setenv(k, v)
    proc = tws.run_script(*cmd, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    return tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))


def test_cleanup_hook_cleans_request_text_and_keeps_raw_transcript(tmp_path, monkeypatch):
    """Cleanup hook cleans request_text and keeps raw transcript (2026-11-05)."""
    db_path = _voice_case(tmp_path, monkeypatch, "(voice recording)")
    stub_path = Path(__file__).parent / "fixtures" / "cleanup_stub.cjs"
    task = _write_back(db_path, tmp_path, {"DICTATION_CLEANUP_CLI": str(stub_path)}, monkeypatch)
    assert task["request_text"] == EXPECTED_CLEANED
    assert task["transcript"] == SPOKEN  # immutable raw ASR
    assert task["state"] == "received"


def test_cleanup_hook_fails_open_to_raw(tmp_path, monkeypatch):
    """Cleanup hook fails open to raw (2026-11-05)."""
    db_path = _voice_case(tmp_path, monkeypatch, "(voice recording)")
    task = _write_back(db_path, tmp_path, {"DICTATION_CLEANUP_CLI": "/nonexistent/path/cleanup.js"}, monkeypatch)
    assert task["request_text"] == SPOKEN  # raw verbatim
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"


def test_kill_switch_bypasses_the_hook(tmp_path, monkeypatch):
    """Kill switch bypasses the hook (2026-11-05)."""
    db_path = _voice_case(tmp_path, monkeypatch, "(voice recording)")
    stub_path = Path(__file__).parent / "fixtures" / "cleanup_stub.cjs"
    # Use a marker file to prove the stub was NOT invoked
    marker = tmp_path / "stub_invoked.marker"
    # Create a wrapper stub that creates a marker file
    wrapper = tmp_path / "wrapper_stub.js"
    wrapper.write_text(f"""#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const rl = readline.createInterface({{ input: process.stdin, output: process.stdout, terminal: false }});
let data = '';
rl.on('line', (line) => {{ data += line; }});
rl.on('close', () => {{
  try {{
    const input = JSON.parse(data);
    fs.writeFileSync('{marker}', 'invoked');
    console.log(JSON.stringify({{ text: 'K: ' + input.text, note: {{ decided_by: 'stub' }} }}));
    process.exit(0);
  }} catch {{ process.exit(3); }}
}});
""")
    wrapper.chmod(0o755)
    task = _write_back(db_path, tmp_path, {
        "DICTATION_CLEANUP": "off",
        "DICTATION_CLEANUP_CLI": str(wrapper)
    }, monkeypatch)
    assert task["request_text"] == SPOKEN  # raw verbatim
    assert task["transcript"] == SPOKEN
    assert task["state"] == "received"
    assert not marker.exists(), "stub should not have been invoked with kill switch"