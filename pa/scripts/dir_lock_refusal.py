"""What a refused lock-directory mkdir means, shared by every mkdir-lock writer.

The writers live in pa/scripts and in projects/voice-inbox/scripts. This module
sits in pa/scripts because that is the direction the dependency already runs:
voice-inbox reaches into pa/scripts, never the reverse.
"""

from __future__ import annotations

import os
import time


def _refused_lock_age_ms(lock_dir: str, refusal: OSError) -> float | None:
    """Age of the lock that refused our mkdir; None if it has since vanished.

    Windows answers mkdir with access-denied, not "exists", while the previous
    holder's rmdir is still pending. That counts as a live lock (age 0: wait,
    never steal). Elsewhere PermissionError is a real permission problem and
    propagates."""
    if isinstance(refusal, PermissionError):
        if os.name != "nt":
            raise refusal
        return 0.0
    try:
        return (time.time() - os.stat(lock_dir).st_mtime) * 1000
    except FileNotFoundError:
        return None
