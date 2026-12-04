"""Shared SessionStart hook — registers the session's bus identity and reports
roster + pending count as additionalContext.

Fires at session start for Claude-family, Antigravity CLI (agy), and
Gemini-family CLIs (all use the hookEventName 'SessionStart' and the same
hookSpecificOutput.additionalContext field). Family detection: CLAUDECODE env
(set by Claude Code; verified against 2.1.272) → provider 'claude';
ANTIGRAVITY_AGENT env (set by agy; verified against 1.2.3) → provider 'agy';
PA_WORKER overrides both.

AI-255 (2026-09-16): the session registers a DISCRIMINATED address
`provider@repo#<sha256(session_key)[0:8]>` — session key precedence:
PA_BUS_SESSION env → payload session_id → parent pid. The pending count
reports both the discriminated queue and the base `provider@repo` mailbox
(where messages land when no live session existed at send time).

Behavior: PA-worker no-op; ensure-registration with nativeSessionId + the
session's pid; cursor touch ('hook'); emits identity + registry roster size +
pending count. Does NOT consume messages.

Always exits 0. Python stdlib only. <50ms budget.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

try:
    from _host_pid import KAGGLE_BUS_PROVIDERS, kaggle_provider, resolve_host_pid
except ImportError:  # pragma: no cover — script run from an odd cwd
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from _host_pid import KAGGLE_BUS_PROVIDERS, kaggle_provider, resolve_host_pid

try:
    import _bus_common as bc
except ImportError:  # pragma: no cover — script run from an odd cwd
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import _bus_common as bc

SCRIPT_ROOT = Path(__file__).resolve().parents[3]
MAX_CONTEXT_CHARS = 1200
CURSOR_TOUCH_THROTTLE_S = 60
# Mirror of TERM_KEY_VARS in pa/src/lib/bus-queue.ts (sessionTermKey) — the
# terminal-window identity survives the MSYS exec that severs Win32 ancestry.
# ORDER is the contract between both sides.
TERM_KEY_VARS = ('WT_SESSION', 'WEZTERM_PANE', 'TERM_SESSION_ID', 'KONSOLE_DBUS_SESSION', 'TMUX')


def _pa_home() -> Path:
    return bc.pa_home()


def _iso_now() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


def _is_pa_worker() -> bool:
    return bc.is_pa_worker()


def _provider() -> str:
    if os.environ.get('PA_WORKER'):
        return os.environ['PA_WORKER']
    if os.environ.get('OPENCODE'):
        return 'opencode'
    # Kaggle wrapper sessions set BOTH KGCLAUDE_SESSION and CLAUDECODE (same
    # claude.exe) — checked first or they register as 'claude';
    # KGCLAUDE_FAMILY picks kgzclaude/kgqclaude (_host_pid.kaggle_provider).
    kg = kaggle_provider()
    if kg:
        return kg
    if os.environ.get('CLAUDECODE'):
        return 'claude'
    if os.environ.get('ANTIGRAVITY_AGENT'):
        return 'agy'
    if os.environ.get('CHISEL_SESSION_DB'):
        return 'devin'
    if os.environ.get('CODEX_CLI_PATH'):
        return 'codex'
    if os.environ.get('GEMINI_SESSION_ID') or os.environ.get('GEMINI_CLI_PATH'):
        return 'gemini'
    return 'cli'


def _repo_slug(data: dict) -> str:
    # Neutral name ('no-repo') outside any git checkout — hooks run everywhere.
    return bc.repo_slug(data)


def _address_for_pid(base: str, host_pid: int) -> str:
    """When a payload carries no session key, the session registered under
    this host pid IS this session — return its address rather than minting
    a pid-derived sibling (AI-261). Freshest createdAt wins."""
    try:
        reg = _registry_file()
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


def _self_address(data: dict) -> str:
    if addr := os.environ.get('PA_BUS_ADDRESS'):
        return addr
    base = f'{_provider()}@{_repo_slug(data)}'
    key = os.environ.get('PA_BUS_SESSION') or data.get('session_id')
    if not key:
        host_pid = resolve_host_pid(_provider())
        existing = _address_for_pid(base, host_pid)
        if existing:
            return existing
        key = host_pid
    n = int(hashlib.sha256(str(key).encode('utf-8')).hexdigest()[:8], 16)
    return f'{base}#{n}'


def _sanitize_for_path(addr: str) -> str:
    return bc.sanitize(addr)


def _registry_file() -> Path:
    return _pa_home() / 'queues' / 'registry.json'


def _cursor_file(addr: str) -> Path:
    return _pa_home() / 'queues' / f'{_sanitize_for_path(addr)}.cursor.json'


def _term_key() -> str:
    """Terminal-window identity (`VAR=value`), '' when none is set. Env
    survives the MSYS `exec` in the npm `pa` sh-shim where the Win32 parent
    chain does not (AI-272) — descendants of this session resolve the
    registration through it. Mirrors sessionTermKey() in bus-queue.ts."""
    for k in TERM_KEY_VARS:
        v = os.environ.get(k)
        if v:
            return f'{k}={v}'
    return ''


def _pending_count(addr: str, reader: str) -> int:
    """Unread-for-this-reader count (AI-272): an envelope whose readBy carries
    `reader` is read — it stays queued for other readers and re-reads, but it
    is not pending here."""
    try:
        path = _pa_home() / 'queues' / f'{_sanitize_for_path(addr)}.jsonl'
        if not path.is_file():
            return 0
        n = 0
        for line in path.read_text(encoding='utf-8').splitlines():
            if not line.strip():
                continue
            try:
                env = json.loads(line)
            except Exception:
                n += 1  # an unparseable line is still pending evidence
                continue
            read_by = env.get('readBy') if isinstance(env, dict) else None
            if not (isinstance(read_by, list) and reader in read_by):
                n += 1
        return n
    except Exception:
        return 0


# Claude-family providers sharing claude.exe and the messaging-pipe protocol (D1).
# Compared against _provider(); PA_WORKER rides verbatim so a dispatched
# PA_WORKER=zclaude row is family too.
_CLAUDE_PIPE_FAMILY = ('claude', 'zclaude') + KAGGLE_BUS_PROVIDERS


def _delivery_manifest() -> dict:
    """WP-G (cli-fleet wave): tolerant read of <PA_HOME>/cli-fleet/*.json →
    {provider: {'arm', 'pipe_family'}}. Missing dir / corrupt file / off-schema
    delivery block = skipped silently (built-ins apply). Twin of
    readDeliveryArms() in pa/src/lib/cli-fleet.ts — same validation rule."""
    out: dict = {}
    try:
        d = _pa_home() / 'cli-fleet'
        for f in sorted(d.glob('*.json')):
            try:
                raw = json.loads(f.read_text(encoding='utf-8'))
                name = raw.get('name')
                dl = raw.get('delivery')
                if not isinstance(name, str) or not name or not isinstance(dl, dict):
                    continue
                if dl.get('arm') not in ('http-post', 'claude-pipe', 'hook-event', 'drain-only'):
                    continue
                if not isinstance(dl.get('pipe_family'), bool):
                    continue
                if dl.get('listener_flag') is not None and not isinstance(dl.get('listener_flag'), str):
                    continue
                out[name] = {'arm': dl['arm'], 'pipe_family': dl['pipe_family']}
            except Exception:
                continue
    except Exception:
        return {}
    return out


def _is_claude_family() -> bool:
    """Built-in Claude-family provider outside worker mode: its CLI runs the
    FileChanged wake hook, so the row advertises the `watch` capability."""
    return (not _is_pa_worker()) and _provider() in _CLAUDE_PIPE_FAMILY


def _is_pipe_family(provider: str) -> bool:
    """Built-in family by default; a manifest row for the provider OVERRIDES
    the built-in answer (pipe_family true/false)."""
    row = _delivery_manifest().get(provider)
    if row is not None:
        return bool(row['pipe_family'])
    return provider in _CLAUDE_PIPE_FAMILY


def _has_inject(provider: str) -> bool:
    """HTTP-post `inject` capability: opencode built-in; a manifest row
    overrides (arm == 'http-post' only)."""
    row = _delivery_manifest().get(provider)
    if row is not None:
        return row['arm'] == 'http-post'
    return provider == 'opencode'


def _sessions_dir() -> Path:
    """Seam: tests monkeypatch this to a temp dir (never the real home)."""
    return Path.home() / '.claude' / 'sessions'


def _is_pipe_path(p) -> bool:
    return (isinstance(p, str) and 0 < len(p) <= 512
            and '\n' not in p and '..' not in p
            and p.startswith('\\\\.\\pipe\\'))


def _claude_pipe_for_pid(host_pid: int):
    """`<pid>.json` → messagingSocketPath when valid, else None. Never throws —
    a miss means 'register without a pipe'; the daemon's fallback scan covers it."""
    try:
        fp = _sessions_dir() / f'{host_pid}.json'
        if not fp.is_file():
            return None
        data = json.loads(fp.read_text(encoding='utf-8'))
        if not isinstance(data, dict):
            return None
        p = data.get('messagingSocketPath')
        return p if _is_pipe_path(p) else None
    except Exception:
        return None


def _ensure_registered(addr: str, data: dict) -> None:
    try:
        reg = _registry_file()
        data_reg = {}
        if reg.is_file():
            try:
                data_reg = json.loads(reg.read_text(encoding='utf-8'))
            except Exception:
                data_reg = {}
        if not isinstance(data_reg, dict):
            data_reg = {}
        existing = data_reg.get(addr)
        host_pid = resolve_host_pid(_provider())
        tkey = _term_key()
        endpoint = data.get('endpoint')
        endpoint = str(endpoint).strip() if isinstance(endpoint, str) and endpoint.strip() else None
        if isinstance(existing, dict) and existing.get('pid') == host_pid:
            # Row predating termKey gains it here — same upgrade path as
            # WP-A's nativeSessionId/pid backfill (AI-272). An opencode row
            # predating the `inject` capability (bus-delivery wave,
            # 2026-09-26) gains it the same way, every other field preserved.
            # `endpoint` (bus-delivery follow-up, 2026-09-27) backfills the
            # same way — the plugin reports ctx.serverUrl on every
            # session.created fire, so a stale/absent value is refreshed
            # whenever it changes. `claudePipe` (bus claude-pipe wave,
            # 2026-09-28) backfills the same way — the sessions-dir read
            # refreshes a stale/absent value whenever it changes; non-family
            # rows never gain the cap or the field.
            caps = existing.get('capabilities')
            caps_list = caps if isinstance(caps, list) else []
            needs_inject = _has_inject(_provider()) and 'inject' not in caps_list
            needs_endpoint = endpoint is not None and existing.get('endpoint') != endpoint
            needs_claude_pipe = (
                _is_pipe_family(_provider())
                and 'inject-claude-pipe' not in caps_list
            )
            needs_watch = _is_claude_family() and 'watch' not in caps_list
            fresh_pipe = _claude_pipe_for_pid(host_pid) if _is_pipe_family(_provider()) else None
            needs_pipe_refresh = (
                fresh_pipe is not None and existing.get('claudePipe') != fresh_pipe
            )
            if (tkey and existing.get('termKey') != tkey) or needs_inject or needs_endpoint or needs_claude_pipe or needs_pipe_refresh or needs_watch:
                if tkey and existing.get('termKey') != tkey:
                    existing['termKey'] = tkey
                if needs_inject:
                    existing['capabilities'] = (caps_list or ['hooks']) + ['inject']
                if needs_endpoint:
                    existing['endpoint'] = endpoint
                if needs_claude_pipe:
                    existing['capabilities'] = (caps_list or ['hooks']) + ['inject-claude-pipe']
                if needs_pipe_refresh:
                    existing['claudePipe'] = fresh_pipe
                if needs_watch:
                    caps_now = existing.get('capabilities')
                    existing['capabilities'] = (caps_now if isinstance(caps_now, list) else ['hooks']) + ['watch']
                tmp = reg.with_name(reg.name + '.tmp')
                tmp.write_text(json.dumps(data_reg, indent=2), encoding='utf-8')
                os.replace(tmp, reg)
            return
        entry = {
            'capabilities': ['hooks'] + (['inject'] if _has_inject(_provider()) else []) + (['inject-claude-pipe'] if _is_pipe_family(_provider()) else []) + (['watch'] if _is_claude_family() else []),
            'worker': _provider(),
            'pid': host_pid,
            'createdAt': (existing or {}).get('createdAt') or _iso_now(),
        }
        if tkey:
            entry['termKey'] = tkey
        if endpoint:
            entry['endpoint'] = endpoint
        pipe = _claude_pipe_for_pid(host_pid) if _is_pipe_family(_provider()) else None
        if pipe:
            entry['claudePipe'] = pipe
        sid = data.get('session_id')
        if sid:
            entry['nativeSessionId'] = str(sid)
        # Phantom dedupe (AI-261): one host pid = one session; a duplicate
        # nativeSessionId is the same session re-keyed. Drop stale rows so
        # pid→address resolution can't pick a dead one.
        for other, e in list(data_reg.items()):
            if other == addr or not isinstance(e, dict):
                continue
            if sid and (e.get('pid') == host_pid or e.get('nativeSessionId') == str(sid)):
                del data_reg[other]
        data_reg[addr] = entry
        reg.parent.mkdir(parents=True, exist_ok=True)
        tmp = reg.with_name(reg.name + '.tmp')
        tmp.write_text(json.dumps(data_reg, indent=2), encoding='utf-8')
        os.replace(tmp, reg)
    except Exception:
        pass


def _touch_cursor(addr: str, event: str) -> None:
    # Read-modify-write: every other cursor key (delivered, notified, wakes…)
    # survives the heartbeat (F6).
    try:
        cur = _cursor_file(addr)
        if cur.is_file() and (time.time() - cur.stat().st_mtime) < CURSOR_TOUCH_THROTTLE_S:
            return
        bc.write_cursor(addr, {'last_event': event, 'last_event_at': _iso_now(),
                               'pid': resolve_host_pid(_provider())})
    except Exception:
        pass


def _roster_count() -> int:
    try:
        path = _registry_file()
        if not path.is_file():
            return 0
        data = json.loads(path.read_text(encoding='utf-8'))
        return len(data) if isinstance(data, dict) else 0
    except Exception:
        return 0


def main() -> None:
    try:
        data = json.loads(sys.stdin.read())
    except Exception:
        return
    if _is_pa_worker():
        # Worker turns never register, touch a cursor or arm the wake. A turn
        # pinned to a conversation/lane queue only hears its unread count.
        pinned = bc.pinned_turn_address()
        if pinned:
            n = sum(1 for e in bc.read_queue(pinned) if bc.is_unread(e, pinned))
            if n > 0:
                print(json.dumps({
                    'hookSpecificOutput': {
                        'hookEventName': 'SessionStart',
                        'additionalContext': (f'[pa bus] This turn sends and receives as {pinned}. '
                                              f'{n} unread message(s). Read: pa bus inbox {pinned}'),
                    }
                }))
        return

    self_addr = _self_address(data)
    _ensure_registered(self_addr, data)
    _touch_cursor(self_addr, 'hook')

    roster = _roster_count()
    pending = _pending_count(self_addr, self_addr)
    base = f'{_provider()}@{_repo_slug(data)}'
    base_pending = _pending_count(base, self_addr) if self_addr != base else 0

    context = (
        f'[pa bus] You are {self_addr}. Roster: {roster} agents. '
        f'{pending} pending message(s). '
        f'Use bus_inbox (MCP) or `pa bus inbox {self_addr}` (CLI) to read. See bus.md for protocol.'
    )
    if base_pending:
        context += (f' {base_pending} message(s) also sit on the shared base mailbox {base} '
                    f'(sent while no session was live) — `pa bus inbox {base}` or let bus-drain deliver them.')
    out = {
        'hookEventName': 'SessionStart',
        'additionalContext': context[:MAX_CONTEXT_CHARS],
    }
    if _is_claude_family():
        # Arm the CLI's own file watcher on this session's queue (the FileChanged
        # wake hook). The dir must exist for the watch to attach.
        try:
            qdir = _pa_home() / 'queues'
            qdir.mkdir(parents=True, exist_ok=True)
            out['watchPaths'] = [os.path.join(os.path.realpath(str(qdir)), f'{_sanitize_for_path(self_addr)}.jsonl')]
        except Exception:
            pass
    print(json.dumps({'hookSpecificOutput': out}))


if __name__ == '__main__':
    main()
