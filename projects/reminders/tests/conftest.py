"""Safety net: no reminders test may ever reach the real `pa` binary (a verifier
run once leaked real cards into the live inbox). process_reminders' `subprocess`
and `shutil` names are swapped for guards that refuse the real call; a test that
exercises send_reminder_card installs its own stub on them (see
test_pa_notify_delivery.py::_install)."""
import sys
import os
import types

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


@pytest.fixture(autouse=True)
def _never_reach_real_pa(monkeypatch):
    import process_reminders as pr
    import subprocess as real_subprocess

    def refuse(*a, **k):
        raise AssertionError("test attempted a real subprocess call from process_reminders")

    guard_sp = types.SimpleNamespace(
        run=refuse,
        TimeoutExpired=real_subprocess.TimeoutExpired,
        CREATE_NO_WINDOW=getattr(real_subprocess, "CREATE_NO_WINDOW", 0),
    )
    guard_sh = types.SimpleNamespace(which=lambda name, *a, **k: None)
    monkeypatch.setattr(pr, "subprocess", guard_sp)
    monkeypatch.setattr(pr, "shutil", guard_sh)
    yield
