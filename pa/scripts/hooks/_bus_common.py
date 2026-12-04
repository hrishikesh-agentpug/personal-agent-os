"""Shared helpers for the Claude-family bus hooks (session-start, inject, watch).

Python 3.9-compatible, stdlib only. Every helper is fail-silent where a hook
must never break a session; the cursor writer preserves EVERY existing key
(a rewrite that drops `delivered`/`notified`/`wakes` re-delivers mail).

Constants mirror pa/src/lib/bus-queue.ts (BUS_NEUTRAL_REPO, BUS_NOTIFIED_RING,
BUS_CARD_READER) and the wake caps pinned in the bus-unify spec.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

try:
    from _host_pid import kaggle_provider, resolve_host_pid
except ImportError:  # pragma: no cover — script run from an odd cwd
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from _host_pid import kaggle_provider, resolve_host_pid

NEUTRAL_REPO = 'no-repo'
NOTIFIED_RING = 20
WAKE_CAP_PER_HOUR = 6
WAKE_LIST_MAX = 5
CARD_READER = 'pa:card'

_BUS_CONV_RE = re.compile(r'^conv:vi-[0-9a-f]{12}$')
_BUS_LANE_RE = re.compile(r'^lane:-?\d+_\d+$')
_SESSION_RE = re.compile(r'^[a-z][a-z0-9._-]*@[a-z0-9._-]+#\d+$', re.IGNORECASE)
_MAILBOX_RE = re.compile(r'^[a-z][a-z0-9._-]*@[a-z0-9._-]+$', re.IGNORECASE)


def pa_home() -> Path:
    """PA_HOME, else the installer's `~/.pa-home` pointer (first line), else
    `~/.pa` -- the same order pa-hook.sh uses to find the install, so a session
    started without PA_HOME reads the queues the launcher's record belongs to."""
    env = os.environ.get('PA_HOME')
    if env:
        return Path(env)
    try:
        lines = (Path.home() / '.pa-home').read_text(encoding='utf-8').splitlines()
        ptr = lines[0].strip() if lines else ''
        if ptr:
            return Path(ptr)
    except Exception:
        pass
    return Path.home() / '.pa'


def is_pa_worker() -> bool:
    return bool(os.environ.get('PA_WORKER_DISPATCH_ID') or os.environ.get('PA_WORKER_RESOURCE'))


def iso_now() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


def repo_slug(data: dict) -> str:
    """Slug of the nearest `.git` ancestor of the session's directory, or the
    neutral name when there is none (hooks run in every directory)."""
    start = (os.environ.get('CLAUDE_PROJECT_DIR') or os.environ.get('GEMINI_PROJECT_DIR')
             or (data.get('cwd') if isinstance(data, dict) else None) or os.getcwd())
    try:
        cur = Path(start).resolve()
    except Exception:
        return NEUTRAL_REPO
    while True:
        if (cur / '.git').exists():
            slug = re.sub(r'[^a-z0-9]+', '-', cur.name.lower()).strip('-')[:64]
            return slug or NEUTRAL_REPO
        if cur.parent == cur:
            return NEUTRAL_REPO
        cur = cur.parent


def sanitize(addr: str) -> str:
    return addr.replace(':', '+')


def queue_file(addr: str) -> Path:
    return pa_home() / 'queues' / f'{sanitize(addr)}.jsonl'


def cursor_file(addr: str) -> Path:
    return pa_home() / 'queues' / f'{sanitize(addr)}.cursor.json'


def registry_file() -> Path:
    return pa_home() / 'queues' / 'registry.json'


def read_queue(addr: str) -> list:
    """Parsed envelopes (dicts only); unparseable lines are skipped."""
    try:
        qf = queue_file(addr)
        if not qf.is_file():
            return []
        out = []
        for line in qf.read_text(encoding='utf-8').splitlines():
            if not line.strip():
                continue
            try:
                env = json.loads(line)
            except Exception:
                continue
            if isinstance(env, dict):
                out.append(env)
        return out
    except Exception:
        return []


def read_cursor(addr: str) -> dict:
    try:
        cur = json.loads(cursor_file(addr).read_text(encoding='utf-8'))
        return cur if isinstance(cur, dict) else {}
    except Exception:
        return {}


def write_cursor(addr: str, updates: dict) -> dict:
    """Read-modify-write: merge `updates` over the existing cursor, keeping every
    other key, via tmp + os.replace. Returns the merged cursor ({} on failure)."""
    try:
        cur = read_cursor(addr)
        cur.update(updates)
        path = cursor_file(addr)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + '.tmp')
        tmp.write_text(json.dumps(cur), encoding='utf-8')
        os.replace(tmp, path)
        return cur
    except Exception:
        return {}


def is_unread(env: dict, reader: str) -> bool:
    """Unread FOR `reader` until its readBy carries that reader."""
    read_by = env.get('readBy') if isinstance(env, dict) else None
    return not (isinstance(read_by, list) and reader in read_by)


def origin_label(env: dict) -> str:
    """` (machine <m>, profile <p>)` when the envelope carries `origin`, else ''."""
    origin = env.get('origin') if isinstance(env, dict) else None
    if isinstance(origin, dict) and origin.get('machine') and origin.get('profile'):
        return f' (machine {origin["machine"]}, profile {origin["profile"]})'
    return ''


def address_kind(addr: str) -> str:
    """Mirror of busAddressKind(): session | mailbox | conversation | lane | other."""
    if not isinstance(addr, str):
        return 'other'
    if _SESSION_RE.match(addr):
        return 'session'
    if _MAILBOX_RE.match(addr):
        return 'mailbox'
    if _BUS_CONV_RE.match(addr):
        return 'conversation'
    if _BUS_LANE_RE.match(addr):
        return 'lane'
    return 'other'


def pinned_turn_address() -> str:
    """PA_BUS_ADDRESS when it names a conversation or lane (a worker turn pinned
    to a queue), else ''."""
    addr = os.environ.get('PA_BUS_ADDRESS') or ''
    return addr if address_kind(addr) in ('conversation', 'lane') else ''


def claude_provider() -> str:
    if os.environ.get('PA_WORKER'):
        return os.environ['PA_WORKER']
    if os.environ.get('OPENCODE'):
        return 'opencode'
    if os.environ.get('ANTIGRAVITY_AGENT'):
        return 'agy'
    if os.environ.get('CHISEL_SESSION_DB'):
        return 'devin'
    if os.environ.get('CODEX_CLI_PATH'):
        return 'codex'
    # Kaggle wrappers are the same claude.exe — KGCLAUDE_SESSION (+ the
    # KGCLAUDE_FAMILY family pick) is the only thing distinguishing them from
    # a plain claude session (_host_pid.kaggle_provider).
    kg = kaggle_provider()
    if kg:
        return kg
    return 'claude'


def _address_for_pid(base: str, host_pid: int) -> str:
    """Registry-side mirror of the TS resolveSessionBusAddress order: when a
    payload carries no session key, the session registered under this host pid
    IS this session (AI-261). Freshest createdAt wins."""
    try:
        reg = registry_file()
        if not reg.is_file():
            return ''
        data_reg = json.loads(reg.read_text(encoding='utf-8'))
        if not isinstance(data_reg, dict):
            return ''
        best = ('', '')
        for other, e in data_reg.items():
            if not isinstance(e, dict) or not str(other).startswith(base + '#'):
                continue
            if e.get('pid') == host_pid:
                ca = str(e.get('createdAt') or '')
                if ca >= best[0]:
                    best = (ca, str(other))
        return best[1]
    except Exception:
        return ''


def claude_self_address(data: dict) -> str:
    if addr := os.environ.get('PA_BUS_ADDRESS'):
        return addr
    base = f'{claude_provider()}@{repo_slug(data)}'
    key = os.environ.get('PA_BUS_SESSION') or data.get('session_id')
    if not key:
        host_pid = resolve_host_pid(claude_provider())
        existing = _address_for_pid(base, host_pid)
        if existing:
            return existing
        key = host_pid
    n = int(hashlib.sha256(str(key).encode('utf-8')).hexdigest()[:8], 16)
    return f'{base}#{n}'
