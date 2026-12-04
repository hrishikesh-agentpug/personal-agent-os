#!/usr/bin/env python3
"""`ask_filing_placement` timeout must be a REAL bound on Windows (2026-10-06).

`pa` resolves to an npm `.cmd` shim (cmd.exe -> node). `subprocess.run(timeout=)`
kills only cmd.exe and then blocks in communicate() until the node grandchild
closes the inherited pipes, so the timeout bounds nothing. These tests drive the
REAL `ask_filing_placement` against a `.cmd` shim that launches a long-lived
grandchild, injected through the `PA_ROUTE_FILING_CMD` seam.
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "task_complete.py"

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="cmd.exe shim tree-kill is Windows-only")


def load_module():
    spec = importlib.util.spec_from_file_location("task_complete_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def pid_alive(pid: int) -> bool:
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    return str(pid) in out.split()


def write_shim(tmp_path: Path, grandchild_src: str) -> Path:
    gc = tmp_path / "gc.py"
    gc.write_text(grandchild_src, encoding="utf-8")
    shim = tmp_path / "fake-pa.cmd"
    shim.write_text(f'@echo off\r\n"{sys.executable}" "{gc}" %*\r\n', encoding="utf-8")
    return shim


@windows_only
def test_timeout_is_a_real_bound_and_kills_the_grandchild(tmp_path, monkeypatch):
    pid_file = tmp_path / "gc.pid"
    shim = write_shim(tmp_path, (
        "import os, time, sys\n"
        f"open(r'{pid_file}', 'w').write(str(os.getpid()))\n"
        "print('still working', flush=True)\n"
        "time.sleep(60)\n"))
    monkeypatch.setenv("PA_ROUTE_FILING_CMD", json.dumps([str(shim)]))
    monkeypatch.setenv("PA_ROUTE_FILING_TIMEOUT_S", "2")
    mod = load_module()
    started = time.monotonic()
    try:
        result = mod.ask_filing_placement("t", "s", "skill", dry_run=True)
        elapsed = time.monotonic() - started
        assert result == {"kind": "none", "rung": 3, "reason": "timeout"}
        assert elapsed < 10, f"timeout was not a real bound: returned after {elapsed:.1f}s"
        assert pid_file.exists(), "fake grandchild never started"
        gc_pid = int(pid_file.read_text())
        time.sleep(0.5)
        assert not pid_alive(gc_pid), f"grandchild {gc_pid} survived the timeout (orphaned)"
    finally:
        if pid_file.exists():
            pid = int(pid_file.read_text())
            if pid_alive(pid):
                subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


@windows_only
def test_normal_exit_through_cmd_shim_parses_verdict(tmp_path, monkeypatch):
    verdict = {"ok": True, "rung": 2, "placement": {"kind": "none"}}
    shim = write_shim(tmp_path, (
        "import json, sys\n"
        "print('noise line')\n"
        f"print(json.dumps({verdict!r}))\n"))
    monkeypatch.setenv("PA_ROUTE_FILING_CMD", json.dumps([str(shim)]))
    monkeypatch.setenv("PA_ROUTE_FILING_TIMEOUT_S", "20")
    mod = load_module()
    result = mod.ask_filing_placement("t", "s", "skill", dry_run=True)
    assert result.get("rung") == 2
    assert result.get("kind") == "none"
    assert result.get("reason") != "timeout"


@windows_only
def test_nonzero_exit_still_reports_exit_code(tmp_path, monkeypatch):
    shim = write_shim(tmp_path, "import sys\nsys.exit(3)\n")
    monkeypatch.setenv("PA_ROUTE_FILING_CMD", json.dumps([str(shim)]))
    monkeypatch.setenv("PA_ROUTE_FILING_TIMEOUT_S", "20")
    result = load_module().ask_filing_placement("t", "s", "skill")
    assert result == {"kind": "none", "rung": 3, "reason": "exit-3"}
