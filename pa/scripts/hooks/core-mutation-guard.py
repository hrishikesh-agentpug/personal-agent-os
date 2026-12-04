"""Claude Code PreToolUse hook — BLOCKS conversation turn workers from
mutating pa-core (source, tests, scripts, dist, build config) or building pa.

WP-F (plans/2026-11-05-silent-park-page-briefs/WP-F-core-src-mutation-guard.md,
incident 2026-11-04): a conversation worker edited `pa/src/rate-limits-claude.ts`
mid-conversation and built pa dist; the bot's staleness watchdog DEPLOYED the
mid-edit mutant machine-wide. The free-stack LANES are the sanctioned executors
of pa-core changes; a conversation turn worker doing "fix the cutting bug" work
has no business editing pa/src or building pa.

Contract:
  * Discriminator (deterministic, env-based): DENY only when
    `PA_WORKER_RESOURCE` is set (worker-exec stamps every conversation turn
    worker with it) AND `PA_FREE_STACK_LANE` is unset (lane.sh/lane-v2.sh
    export it for sanctioned free-stack executors). Interactive orchestrator
    sessions carry neither; lane-spawned shells carry only the lane var.
    Byte-identity: sessions with no worker env, and lane workers, are
    untouched — only the conversation-worker class changes behavior.
  * Path deny scope: Edit/Write/MultiEdit/NotebookEdit to any path under
    `pa/src/`, `pa/tests/`, `pa/scripts/`, `pa/dist/` (trailing-slash
    prefix-exact, never a bare `pa/s` startsWith), plus the exact files
    `pa/package.json` and `pa/tsconfig.json`. Dist writes are deploys.
  * Build deny scope: a Bash command that runs `(npm|pnpm|yarn) run
    (build|compile)` AND references the pa package (a `pa` token as a path
    segment / word in the command, or the call's cwd is inside `pa/`) is
    denied. Kept narrow: a vi build or a skill build must not match. Tests
    (`npm test`) are allowed — they do not write src/dist.
  * Shape: mirrors the reservation-guard PreToolUse family. Block = exit 2
    with the reason on stderr (the documented PreToolUse block, same as
    checkout-guard.py's block arm). Denials LOG deterministically: one JSONL
    line in `<PA_HOME>/app.log.jsonl` (the same log.ts-shaped surface every
    hook in this family appends to — module `core-mutation-guard`), so the
    denial is queryable without touching worker-edit-audit's dispatch-window
    machinery.
  * Windows-safe: env via `os.environ`, stdlib only, no subprocess, no
    bashisms; path matching is normcased for case-insensitive Windows paths.
  * Failure posture: any internal exception is swallowed and the hook exits 0
    (fail-open, V4 — same as reservation-guard). Byte-identity for every
    non-conversation-worker session holds trivially: the discriminator gate
    returns before any scope check.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path

# pa/scripts/hooks/core-mutation-guard.py -> parents[3] = repo root (same
# layout as reservation-guard.py / checkout-guard.py; V9b — a worktree
# checkout carries its own copy and checks its own tree).
REPO_ROOT = Path(__file__).resolve().parents[3]

EDIT_TOOLS = {'Edit', 'Write', 'MultiEdit', 'NotebookEdit'}

LANE_ENV = 'PA_FREE_STACK_LANE'
WORKER_ENV = 'PA_WORKER_RESOURCE'

# Prefix-exact: trailing slashes keep a sibling like `pa/srcx/` from matching.
CORE_DIR_PREFIXES = ('pa/src/', 'pa/tests/', 'pa/scripts/', 'pa/dist/')
CORE_FILES = ('pa/package.json', 'pa/tsconfig.json')

DENY_EDIT_TEMPLATE = (
    '[pa core-mutation-guard] BLOCKED: conversation helpers do not change the '
    "assistant's own code: `{path}` is core infrastructure (pa/src, pa/tests, "
    'pa/scripts, pa/dist and pa build config are off-limits mid-conversation; '
    'dist writes deploy machine-wide). Coordinate through your dispatch or the '
    'agent bus (`pa bus send`) instead.'
)

DENY_BUILD_TEXT = (
    '[pa core-mutation-guard] BLOCKED: conversation helpers do not build the '
    "assistant's own code: a pa build deploys pa/dist machine-wide through the "
    'watchdog, and a mid-edit build shipped a mutant on 2026-11-04. Coordinate '
    'through your dispatch or the agent bus (`pa bus send`) instead.'
)

# A build run: package-manager word, then `run build|compile` within the same
# shell segment (no `;`, `&&`, `|` or newline may sit between — the lazy run
# keeps the pm word and the verb in one segment). `npm test` never matches.
BUILD_RUN_RE = re.compile(r'\b(?:npm|pnpm|yarn)\b[^;&|\n]*?\brun\s+(?:build|compile)\b')

# "References the pa package": `pa` as a path segment or standalone word —
# covers ` pa/`, ` pa"`, `/pa"`, `cd pa &&`, `--prefix pa`. `npm`, `patch`,
# `parallel`, `PA_HOME` (case-sensitive) never match. Only consulted when
# BUILD_RUN_RE already matched, so the narrowness guarantee ("a vi build or a
# skill build must NOT match") holds.
PA_REF_RE = re.compile(r'(?:^|[\s/\\="\'(])pa(?=$|[\s/\\=."\'():;,|&])')

MAX_LOGGED_COMMAND = 300


def _norm(p: str) -> str:
    return os.path.normcase(p)


_CORE_DIR_PREFIXES_N = tuple(_norm(p) for p in CORE_DIR_PREFIXES)
_CORE_FILES_N = frozenset(_norm(p) for p in CORE_FILES)


def _is_conversation_worker() -> bool:
    """The deterministic discriminator (brief contract §1): a conversation
    turn worker carries PA_WORKER_RESOURCE but not PA_FREE_STACK_LANE."""
    return bool(os.environ.get(WORKER_ENV)) and not os.environ.get(LANE_ENV)


def _pa_home() -> Path:
    return Path(os.environ.get('PA_HOME') or (Path.home() / '.pa'))


def _iso_now() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


def _append_log(pa_home: Path, tool_name: str, target: str, session_id: str) -> None:
    """One deterministic JSONL line per denial — the log.ts top-level shape
    the whole hook family appends (see reservation-guard._append_log), so
    existing log readers parse it unchanged. Swallowed on failure: the block
    itself (exit 2) must never depend on the log write."""
    try:
        entry = {
            'timestamp': _iso_now(),
            'level': 'warn',
            'module': 'core-mutation-guard',
            'message': 'core mutation denied',
            'refId': 's-' + secrets.token_hex(6),
            'path': target[:MAX_LOGGED_COMMAND],
            'toolName': tool_name,
            'hookSessionId': session_id,
            'dispatchId': os.environ.get('PA_WORKER_DISPATCH_ID'),
        }
        pa_home.mkdir(parents=True, exist_ok=True)
        with open(pa_home / 'app.log.jsonl', 'a', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(entry) + '\n')
    except Exception:
        pass


def _rel_under_repo(raw_path: str, cwd: str):
    """Absolute-or-relative input -> repo-relative forward-slash path, or None
    when it lies outside REPO_ROOT. Same containment logic as
    reservation-guard.py (normcased boundary, no git subprocess)."""
    p = Path(raw_path)
    if not p.is_absolute():
        p = Path(cwd or os.getcwd()) / raw_path
    try:
        p = p.resolve()
    except Exception:
        return None
    p_str = _norm(str(p))
    root_str = _norm(str(REPO_ROOT))
    if not (p_str == root_str or p_str.startswith(root_str + os.sep)):
        return None
    return (str(p)[len(str(REPO_ROOT)):].lstrip('/\\') or '.').replace('\\', '/')


def _is_core_path(rel: str) -> bool:
    rel_n = _norm(rel)
    return rel_n in _CORE_FILES_N or rel_n.startswith(_CORE_DIR_PREFIXES_N)


def _check_edit(payload: dict) -> int:
    tool_input = payload.get('tool_input') or {}
    raw_path = tool_input.get('file_path') or tool_input.get('path') or tool_input.get('notebook_path')
    if not isinstance(raw_path, str) or not raw_path:
        return 0
    rel = _rel_under_repo(raw_path, payload.get('cwd') or os.getcwd())
    if rel is None or not _is_core_path(rel):
        return 0
    session_id = str(payload.get('session_id') or '')
    _append_log(_pa_home(), payload.get('tool_name') or 'Edit', rel, session_id)
    sys.stderr.write(DENY_EDIT_TEMPLATE.format(path=rel) + '\n')
    return 2


def _references_pa(command: str, cwd: str) -> bool:
    if PA_REF_RE.search(command):
        return True
    # The call itself runs inside pa/ — a bare `npm run build` there builds pa.
    try:
        cwd_n = _norm(str(Path(cwd or os.getcwd()).resolve()))
        pa_n = _norm(str(REPO_ROOT / 'pa'))
        return cwd_n == pa_n or cwd_n.startswith(pa_n + os.sep)
    except Exception:
        return False


def _check_bash(payload: dict) -> int:
    tool_input = payload.get('tool_input') or {}
    command = tool_input.get('command')
    if not isinstance(command, str) or not command:
        return 0
    if not BUILD_RUN_RE.search(command):
        return 0
    if not _references_pa(command, payload.get('cwd') or os.getcwd()):
        return 0
    session_id = str(payload.get('session_id') or '')
    _append_log(_pa_home(), 'Bash', command, session_id)
    sys.stderr.write(DENY_BUILD_TEXT + '\n')
    return 2


def _run() -> int:
    payload = json.loads(sys.stdin.read())
    if not isinstance(payload, dict):
        return 0
    # Discriminator gate FIRST — every other session class pays one env read
    # and nothing else (byte-identity, brief contract §7).
    if not _is_conversation_worker():
        return 0
    tool = payload.get('tool_name')
    if tool in EDIT_TOOLS:
        return _check_edit(payload)
    if tool == 'Bash':
        return _check_bash(payload)
    return 0


def main() -> int:
    try:
        return _run()
    except Exception:
        return 0  # never break the session on our own failure (V4)


if __name__ == '__main__':
    sys.exit(main())
