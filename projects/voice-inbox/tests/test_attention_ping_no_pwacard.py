#!/usr/bin/env python3
"""Both worker scripts' `fire_attention_ping` must spawn `pa ping` with
`--no-pwacard`: the ledger row the caller just wrote/updated IS the durable
card, so the pwaCard leg would mint a second, duplicate attention-card
conversation mirroring it (44 dupes/3 days, 2026-09-28; see
projects/voice-inbox/CLAUDE.md "Attention").

Imports both scripts as modules (they guard their CLI under
`if __name__ == "__main__"`) and monkeypatches shutil.which + subprocess.Popen
to capture the spawned argv without actually invoking `pa`.
"""

import os
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))

import task_complete  # noqa: E402
import task_input  # noqa: E402


class _FakePopen:
    def __init__(self, argv, **kwargs):
        self.argv = argv
        self.kwargs = kwargs


@pytest.mark.parametrize("module", [task_complete, task_input])
def test_fire_attention_ping_passes_no_pwacard(monkeypatch, module):
    monkeypatch.delenv("PA_NOTIFY_DISABLED", raising=False)
    monkeypatch.setattr(module.shutil, "which", lambda name: "pa")

    captured = {}

    def fake_popen(argv, **kwargs):
        captured["argv"] = argv
        return _FakePopen(argv, **kwargs)

    monkeypatch.setattr(module.subprocess, "Popen", fake_popen)

    module.fire_attention_ping("a title", "a body")

    assert "argv" in captured, "subprocess.Popen was not invoked"
    argv = captured["argv"]
    try:
        assert argv[0] == "pa"
        assert "ping" in argv
        assert "--no-pwacard" in argv, f"missing --no-pwacard in spawned argv: {argv}"
        # Webpush/toast/private-ping legs are unchanged by this fix — only the
        # pwaCard leg (which would mint a duplicate ledger-mirroring
        # conversation) is suppressed.
        for untouched_flag in ("--no-toast", "--no-ping", "--no-webpush"):
            assert untouched_flag not in argv, (
                f"{untouched_flag} must not be added — only --no-pwacard "
                f"is this fix's concern: {argv}"
            )
    finally:
        # fire_attention_ping wrote a real payload file via tempfile.mkstemp;
        # the faked Popen never runs `pa ping --cleanup` to remove it.
        if "--payload-file" in argv:
            payload_path = argv[argv.index("--payload-file") + 1]
            if os.path.exists(payload_path):
                os.unlink(payload_path)
