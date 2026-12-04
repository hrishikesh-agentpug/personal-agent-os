"""vi pytest conftest (account-isolation WP-17, SPEC §3.12 item 4): pins PA_HOME to a fresh
temp dir at import time, before any test module loads — the python twin of the vi TS preload.
A test's own monkeypatch.setenv("PA_HOME", …) still wins (pytest imports conftest first)."""
import os
import tempfile

os.environ["PA_HOME"] = tempfile.mkdtemp(prefix="vi-pytest-")
