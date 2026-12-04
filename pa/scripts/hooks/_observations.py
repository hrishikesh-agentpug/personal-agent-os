"""Awareness observation writer/reader shared by the Python hooks (WP-H,
phase-1 automatic work publication, R3, 2026-09-25).

Mirrors `pa/src/lib/observations.ts` (WP-A) byte-for-byte for the record
shape a hook/plugin writer produces (`source: 'hook'|'plugin'`), so
`readObservationFile`/`readObserved` on the TypeScript side parse these
lines with no special-casing. Stdlib only, no subprocess — hooks run inside
a tight timeout budget.

Behavior (see plans/2026-09-25-architecture-foundations-PHASE1-SPEC.md
§4.13 for the fixed contract):
  * `repo_rel_paths` resolves a tool call's edited path against the repo
    root using the exact containment logic `reservation-guard.py` already
    uses (normcase membership, separator-boundary, forward-slash rel).
  * `append_observation` appends one JSON line (key order pinned) to the
    writer's per-session file under `~/.pa/observations/`.
  * `read_observations` is the guard hook's tolerant reader: malformed
    lines are skipped, never raised; only lines within the awareness
    window are returned.
  * `self_address` delegates to `bus-inject-claude.py`'s `_self_address` so
    a hook's own observation address always matches its own bus address —
    loaded lazily (importlib) to avoid a load-time import cycle, since
    `bus-inject-claude.py` itself imports this module.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

AWARENESS_WINDOW_S = 7200

def manifest_edit_tools(home=None) -> frozenset:
    """Union of `hook_events.edit_tools` over `<PA_HOME>/cli-fleet/*.json`
    (WP-E2). Missing dir / corrupt file / wrong shape = skipped silently."""
    base = Path(home) if home is not None else Path(
        os.environ.get('PA_HOME') or os.path.join(os.path.expanduser('~'), '.pa'))
    found = set()
    try:
        files = sorted((base / 'cli-fleet').glob('*.json'))
    except OSError:
        return frozenset()
    for f in files:
        try:
            tools = json.loads(f.read_text(encoding='utf-8'))['hook_events']['edit_tools']
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if isinstance(tools, list):
            found.update(t for t in tools if isinstance(t, str) and t)
    return frozenset(found)


_BUILTIN_EDIT_TOOLS = frozenset({
    'Edit', 'Write', 'MultiEdit', 'NotebookEdit',
    'write_file', 'edit_file', 'replace', 'write', 'edit',
    # agy's real edit tools (class-B review follow-up, 2026-09-25, item 3).
    'write_to_file', 'replace_file_content',
})
EDIT_TOOLS = _BUILTIN_EDIT_TOOLS | manifest_edit_tools()

# Precedence order when more than one key is present in tool_input.
PATH_KEYS = ('file_path', 'notebook_path', 'path', 'filePath', 'absolute_path', 'target_file', 'TargetFile')

_NAME_RE = re.compile(r'^[A-Za-z0-9@#+._-]+\.jsonl(\.prune-\d+)?$')

_bus_inject_claude_module = None


def _iso_now() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


def observations_dir(pa_home: Path) -> Path:
    return pa_home / 'observations'


def writer_file(pa_home: Path, addr: str) -> Path:
    return observations_dir(pa_home) / f"{addr.replace(':', '+')}.jsonl"


def repo_slug(root: Path) -> str:
    return re.sub(r'[^a-z0-9]+', '-', root.name.lower()).strip('-')[:64]


def repo_rel_paths(tool_name, tool_input, cwd, repo_root: Path) -> list:
    """Repo-relative forward-slash paths for an edit tool call, else [].
    Containment logic mirrors reservation-guard.py:204-218 exactly (normcase
    membership, separator-boundary, rel sliced from the original-cased
    strings)."""
    if tool_name not in EDIT_TOOLS:
        return []
    if not isinstance(tool_input, dict):
        return []
    raw_path = None
    for key in PATH_KEYS:
        v = tool_input.get(key)
        if isinstance(v, str) and v:
            raw_path = v
            break
    if raw_path is None:
        return []

    p = Path(raw_path)
    if not p.is_absolute():
        p = Path(cwd or os.getcwd()) / raw_path
    p = p.resolve()

    p_str = os.path.normcase(str(p))
    root_str = os.path.normcase(str(repo_root))
    if not (p_str == root_str or p_str.startswith(root_str + os.sep)):
        return []

    rel = (str(p)[len(str(repo_root)):].lstrip('/\\') or '.').replace('\\', '/')
    if rel == '.':
        return []
    return [rel]


def append_observation(pa_home: Path, addr: str, *, provider: str, source: str,
                        pid: int, paths: list, repo: str) -> None:
    """Appends one observation line. Raises on IO failure — callers wrap
    this in their own try/except (hooks never let a failure here surface)."""
    file = writer_file(pa_home, addr)
    file.parent.mkdir(parents=True, exist_ok=True)
    rec = {
        'ts': _iso_now(),
        'kind': 'observed',
        'source': source,
        'provider': provider,
        'session': addr,
        'repo': repo,
        'bus': addr,
        'pid': pid,
        'paths': paths,
    }
    with open(file, 'a', encoding='utf-8', newline='\n') as f:
        f.write(json.dumps(rec, separators=(',', ':')) + '\n')


def read_observations(pa_home: Path, *, now_epoch: float, window_s: int = AWARENESS_WINDOW_S) -> list:
    """Tolerant reader for the guard hook — never raises. Returns line dicts
    (parsed JSON objects) whose `ts` falls within [now - window_s, now + 60]."""
    out: list = []
    d = observations_dir(pa_home)
    try:
        entries = list(d.iterdir())
    except Exception:
        return out

    lo = now_epoch - window_s
    hi = now_epoch + 60
    for entry in entries:
        try:
            if not entry.is_file() or not _NAME_RE.match(entry.name):
                continue
        except Exception:
            continue
        try:
            if entry.stat().st_mtime < lo:
                continue
        except Exception:
            continue
        try:
            text = entry.read_text(encoding='utf-8')
        except Exception:
            continue
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if not isinstance(rec, dict):
                continue
            ts = rec.get('ts')
            if not isinstance(ts, str):
                continue
            try:
                ts_epoch = datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp()
            except Exception:
                continue
            if not (lo <= ts_epoch <= hi):
                continue
            out.append(rec)
    return out


def self_address(data: dict) -> str:
    """Delegates to bus-inject-claude.py's `_self_address` (lazy import,
    cached as module 'bus_inject_claude' — avoids the load-time cycle since
    bus-inject-claude.py imports THIS module at its own top level)."""
    global _bus_inject_claude_module
    if _bus_inject_claude_module is None:
        import importlib.util
        hooks_dir = Path(__file__).resolve().parent
        spec = importlib.util.spec_from_file_location('bus_inject_claude', hooks_dir / 'bus-inject-claude.py')
        module = importlib.util.module_from_spec(spec)
        sys.modules.setdefault('bus_inject_claude', module)
        spec.loader.exec_module(module)
        _bus_inject_claude_module = module
    return _bus_inject_claude_module._self_address(data)
