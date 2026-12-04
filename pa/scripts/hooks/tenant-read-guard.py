"""Claude Code PreToolUse hook — member-tenant tool-reach fence (path denial).

WP-9 of the member-tenant leak-fence wave (spec §3.3,
plans/2026-11-18-member-tenant-leak-SPEC.md): member-class voice-inbox
workers are FULL-TOOL agents on the operator's machine; the member prompt
envelope (WP-7) is a soft fence. This hook is the hard one: when the
dispatch stamps `PA_WORKER_TENANT_ROLE=member`, reads/reaches into the
OPERATOR's personal surfaces are denied at the tool boundary — profile,
memory, reminders, open promises, operator Gmail OAuth, secrets, logs/tees,
frozen telegram stores, the operator's lane brain and store files, CLI
session transcripts, and the repo's private planning surfaces.

Shape: mirrors the sibling `core-mutation-guard.py` (same hook family) —
  * Discriminator (deterministic, env-based): the guard ARMS only when
    `PA_WORKER_TENANT_ROLE == 'member'` (stamped at the WP-5 dispatch seam
    beside PA_VOICE_INBOX_TENANT / PA_VOICE_INBOX_TASK_IDS). Absent or any
    other value (operator dispatches stamp NOTHING) -> exit 0 before any
    check — operator byte-identity holds trivially.
  * Tool scope: Read/Grep/Glob (deny on file_path/path), and
    Edit/Write/MultiEdit/NotebookEdit too (defense in depth), all matched
    normcased (Windows-safe); Bash is a BEST-EFFORT string layer.
  * Allowances: her OWN lane-threads/topic-brains paths (they carry the
    PA_VOICE_INBOX_TENANT id by construction) and her OWN task files under
    voice-inbox/files/ + answers/ (paths carrying one of the
    PA_VOICE_INBOX_TASK_IDS ids). Fail-closed: without the env stamps there
    is NO allowance, and a foreign `.t-<id>` suffix never opens anything.
  * Bash layer: denies commands whose normcased text contains a denied path
    string, with two coarse allow-outs per spec: db commands containing
    `tenant_id` (her own task scripts legitimately open the db), and
    lane/brain/files classes allowed when the command carries her tenant id
    or one of her task ids. Command-string matching is coarse by design
    (declared residual, spec §3.7(5)).
  * Denials log one JSONL line (`module: 'tenant-read-guard'`) in
    `<PA_HOME>/app.log.jsonl` — the same log.ts-shaped surface the whole
    hook family appends to — and the block text is an honest refusal: this
    account cannot access the operator's personal files.
  * The member env fence is text-level; name-building forms (`$()`, braces,
    backticks, `$'..'`) in an assignment / export / unset / env / declare name
    are refused by shape for members.
  * Failure posture: any internal exception is swallowed and the hook exits
    0 (fail-open, same as the family). Stdlib only, no subprocess.

NOT denied (deliberate, spec §3.3): docs/** + pa/docs/** (published
framework), script execution under projects/ (her sanctioned task flows),
model/quota tooling config. (The Ecosystem KB / notes tree is NOT shared: it is
denied whole since 2026-11-23.)

Operator arm (account-isolation WP-19, spec §20): an UNARMED session — no
role env, the operator's own claude-family sessions — is refused (exit 2,
OPERATOR_REFUSAL) only when it opens a family account's OWN spaces: the
bare spaces/members node, anything under spaces/members/, a member lane
brain dir (topic-brains/<key>.t-<id>/) or lane store
(voice-inbox/lane-threads/<key>.t-<id>.json), a Grep/Glob rooted at or
inside one, or a Bash command naming one anchored to this home. Ancestor
search roots stay open (H14), unknown shapes stay open (positive match
only), and every internal error fails OPEN for the operator (H22) — the
member arm above stays fail-closed and byte-identical.

Binding (probe-verified, WP-09-REPORT): the registration lives in
user-level ~/.claude/settings.json — repo-level .claude/settings.json does
NOT bind for brain-dir-cwd workers (no .claude ancestor outside the repo;
core-mutation-guard's zero-production-firings gap, reported not fixed here).
"""

from __future__ import annotations

import json
import os
import re
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path

# pa/scripts/hooks/tenant-read-guard.py -> parents[3] = repo root (same
# layout as core-mutation-guard.py). NEVER a hardcoded machine path: the
# deny list derives the repo from the hook file's own location.
REPO_ROOT = Path(__file__).resolve().parents[3]

# The claude CLI home (session transcripts + operator brain records).
# A module global so tests can pin a temp dir (mirrors REPO_ROOT pinning).
CLAUDE_HOME = Path.home() / '.claude'

# The operator's notes tree (Ecosystem KB, Mail Briefs, archive, privateroot/...).
# DENIED WHOLE to a member (2026-11-23 KB-exposure fix: the KB holds the
# operator's most sensitive personal data). NEVER a hardcoded machine path: the
# roots are DERIVED from <PA_HOME>/secrets.env (or the process env) - an
# explicit PA_NOTES_ROOT, else the parent of the Ecosystem KB dir
# (PA_KB_SOURCES_PATH is a file inside it), else the parent of
# OBSIDIAN_BRIEFS_DIR, plus every os.pathsep-separated dir in
# PA_PRIVATE_ROOTS (decision 7, C1: extra operator-only folders). NOTES_ROOT
# stays a module global so tests can pin a temp
# dir (mirrors CLAUDE_HOME); None = derive. No key resolves => no extra deny
# and ONE warning line in app.log.jsonl (the other roots still apply).
NOTES_ROOT = None
_NOTES_KEYS = ('PA_NOTES_ROOT', 'PA_KB_SOURCES_PATH', 'OBSIDIAN_BRIEFS_DIR',
               'PA_PRIVATE_ROOTS')

ROLE_ENV = 'PA_WORKER_TENANT_ROLE'
TENANT_ENV = 'PA_VOICE_INBOX_TENANT'
TASK_IDS_ENV = 'PA_VOICE_INBOX_TASK_IDS'
DISPATCH_ID_ENV = 'PA_WORKER_DISPATCH_ID'

FILE_TOOLS = {'Read', 'Grep', 'Glob', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'}

# Knowledge spaces (account-isolation WP-3; layout pinned to
# pa/src/lib/knowledge-spaces.ts by test_proof10g): spaces/common is the
# publisher-rewritten shared folder (member READ-ONLY), spaces/members/<id>
# is each member's own dir, everything else under spaces/ (approvals.json,
# approval-asks.json, proposals/, the bare nodes) is operator-only.
SPACES_PREFIX = 'spaces/'
SPACES_COMMON_PREFIX = 'spaces/common/'
SPACES_MEMBERS_PREFIX = 'spaces/members/'
WRITE_TOOLS = {'Edit', 'Write', 'MultiEdit', 'NotebookEdit'}

# Account-isolation operator arm (WP-19, spec §20): the refusal text an
# UNARMED (operator) session gets when it reaches a family account's own
# notes or lane files. The member-facing DENY_TEMPLATE stays untouched.
OPERATOR_REFUSAL = ("Blocked: operator sessions do not open a family account's own notes "
                    "or lane files (account isolation). Use the app, or ask the account holder.")
# A member lane store or brain dir: '<key>.t-<tenant id>[.ext]'
MEMBER_SEGMENT_MARK = '.t-'

MAX_LOGGED_PATH = 300

# ---- Deny list (spec §3.3) — all relative to PA_HOME unless noted ----

# Exact files under PA_HOME.
PA_EXACT_FILES = (
    'data/profile.json',
    'reminders.json',
    'google-token.json',
    'google-credentials.json',
    'google-credentials-telegram.json',
    'google-telegram-auth.json',
    'secrets.env',
    'config.yaml',
    'voice-inbox/jwt-secret',
    'conversation-history.jsonl',
    'open-promises.json',
    '.claude/open-promises.json',
    'decisions.sqlite',
    'feedback-rules.yaml',
    'self-improver-audit.jsonl',
    'self-improver-reviews.json',
    'systemic-findings.json',
    'fix-ledger.json',
    'recall.sqlite',
    'alert-census.json',
    'topic-lane-health.json',
    # The voice-inbox db, BOTH spellings seen in the wild.
    'voice-inbox/ledger.sqlite',
    'voice_inbox.db',
    'voice-inbox/lane-claims.jsonl',
)

# Directory prefixes under PA_HOME — flat deny (no allowance).
PA_DIR_PREFIXES = (
    'archive/',
    'logs/',
    'condition-resume/',
    'topic-threads/',
    'session-copies/',
    'topic-tasks/',
    'observations/',
    'notes/',
    # The shared PA Chrome's user-data-dir (every account's profile - cookies,
    # history, saved logins) and two older profile dirs (member capabilities
    # wave, 2026-11-30). Chrome itself reads them; a member's file tools never.
    'browser-profile/',
    'browser-profile-tmp/',
    'chrome-profile/',
    # The credential vault (vault.key, vault.key.wrapped, credentials.enc).
    'vault/',
)

# Directory prefixes under PA_HOME — denied EXCEPT her tenant id (or, for
# files/answers, one of her task ids) appears in the path.
TENANT_ALLOW_PREFIXES = (
    'voice-inbox/lane-threads/',
    'topic-brains/',
)
TASK_ID_ALLOW_PREFIXES = (
    'voice-inbox/files/',
    'voice-inbox/answers/',
)

# Filename shapes (checked against the pa_home-relative path).
RECALL_INDEX_PREFIX = 'recall.sqlite'
TOP_LEVEL_DB_MARK = '.sqlite'
TELEGRAM_STORE_PREFIX = 'telegram-'          # all frozen stores, top level
PROFILE_HISTORY_PREFIX = 'data/profile-history-archive'
ROUTE_QUEUE_DIR = 'voice-inbox/'
ROUTE_QUEUE_NAME_PREFIX = 'route-queue'
ROUTE_QUEUE_SUFFIX = '.jsonl'

# Under ~/.claude (CLAUDE_HOME).
CLAUDE_DIR_PREFIXES = (
    'projects/',
    'brain/',
)
CLAUDE_EXACT_FILES = (
    'machine-notes.md',
    'shared-capabilities.md',
)

# Repo-private surfaces (repo derived from the hook file's own location).
REPO_DIR_PREFIXES = (
    'plans/',
    'inventory/',
    'scratch/',
    # Private-repo copy of the vault key.
    'vault-key-backup/',
)
REPO_EXACT_FILES = (
    'BACKLOG.md',
    'MEMORY.md',
    'CLAUDE.md',
    'FILE_INVENTORY.md',
)

# Bash-layer denial classes (allow-outs differ per class, spec §3.3).
_DB_FILES = ('voice-inbox/ledger.sqlite', 'voice_inbox.db')

# Bash layer, vault: tokens that deny regardless of path spelling or cwd (a
# relative `cat vault-key-backup/vault.key` names no absolute denied path).
# VAULT_SCRIPT_RE matches the two secret-printing scripts by basename - any
# path prefix, any interpreter, `-m` / import spellings included.
VAULT_NAME_TOKENS = ('vault-key-backup', 'vault.key', 'credentials.enc')
VAULT_SCRIPT_RE = re.compile(r'(?<![a-z0-9_-])(?:credential_vault|totp_code)(?:\.py)?(?![a-z0-9_])')

# Member-facing refusal text is read by the member's AI worker, which then
# answers the person. Never echo the command, a path, an env-var name or any
# internal vocabulary here; the detail goes to the log line only.
DENY_TEMPLATE = (
    "That isn't available from this account, so tell the person plainly what "
    "you can't do here, offer what you can, and don't try another way."
)


def _norm(p: str) -> str:
    return os.path.normcase(p)


def _pa_home() -> Path:
    return Path(os.environ.get('PA_HOME') or (Path.home() / '.pa'))


def _secrets_env_values(pa_home: Path) -> dict:
    """The notes keys from <PA_HOME>/secrets.env (simple KEY=VALUE, optional
    `export `, optional quotes, `#` comments). Fail-soft to {}."""
    out = {}
    try:
        text = (pa_home / 'secrets.env').read_text(encoding='utf-8', errors='replace')
    except Exception:
        return out
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        if line.startswith('export '):
            line = line[7:].lstrip()
        key, _eq, val = line.partition('=')
        key = key.strip()
        if key in _NOTES_KEYS:
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
                val = val[1:-1]
            if val:
                out[key] = val
    return out


def _notes_roots() -> list:
    """Every derived notes root (Paths). Empty when nothing resolves."""
    if NOTES_ROOT is not None:
        return [Path(NOTES_ROOT)]
    vals = dict(_secrets_env_values(_pa_home()))
    for k in _NOTES_KEYS:
        if os.environ.get(k):
            vals[k] = os.environ[k]
    roots = []
    if vals.get('PA_NOTES_ROOT'):
        roots.append(Path(vals['PA_NOTES_ROOT']))
    if vals.get('PA_KB_SOURCES_PATH'):
        roots.append(Path(vals['PA_KB_SOURCES_PATH']).parent.parent)
    if vals.get('OBSIDIAN_BRIEFS_DIR'):
        roots.append(Path(vals['OBSIDIAN_BRIEFS_DIR']).parent)
    if vals.get('PA_PRIVATE_ROOTS'):
        for part in vals['PA_PRIVATE_ROOTS'].split(os.pathsep):
            if part:
                roots.append(Path(part))
    uniq, seen = [], set()
    for rt in roots:
        key = _norm(str(rt))
        if key not in seen and len(rt.parts) >= 2:  # never a drive root
            seen.add(key)
            uniq.append(rt)
    return uniq


# The operator's PROFILE root (WP-FENCE, public/private split): the personal data
# repo (plans/, memory, ...). Resolved the way pa/src/lib/roots.ts does: env
# PA_PROFILE_ROOT, else profile.data_repo in <PA_HOME>/config.yaml (absolute, ~
# expanded), else none. DENIED WHOLE to a member, exactly like the notes tree.
# A root equal to / overlapping the framework root is ignored (single mode:
# the repo-private list already governs). PROFILE_ROOT is a module global so
# tests can pin a temp dir; None = derive.
PROFILE_ROOT = None


def _config_data_repo(pa_home: Path):
    """profile.data_repo from <PA_HOME>/config.yaml without a YAML dependency
    (stdlib only): the first `data_repo:` line inside the top-level `profile:`
    block. Fail-soft to None."""
    try:
        text = (pa_home / 'config.yaml').read_text(encoding='utf-8', errors='replace')
    except Exception:
        return None
    in_block = False
    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith('#'):
            continue
        if not raw[0].isspace():
            in_block = raw.split('#', 1)[0].strip() == 'profile:'
            continue
        if in_block:
            key, _c, val = raw.strip().partition(':')
            if key.strip() == 'data_repo':
                val = val.split(' #', 1)[0].strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
                    val = val[1:-1]
                return val or None
    return None


def _profile_roots() -> list:
    """The operator's profile root as a one-item list of Path, or []."""
    if PROFILE_ROOT is not None:
        cand = str(PROFILE_ROOT)
    else:
        cand = os.environ.get('PA_PROFILE_ROOT') or _config_data_repo(_pa_home())
    if not cand:
        return []
    if cand == '~' or cand.startswith('~/') or cand.startswith('~\\'):
        cand = os.path.expanduser(cand)
    p = Path(cand)
    if not p.is_absolute() or len(p.parts) < 2:  # never relative, never a drive root
        return []
    p_n = _norm(str(_root(p)))
    f_n = _norm(str(_root(REPO_ROOT)))
    if p_n == f_n or p_n.startswith(f_n + os.sep) or f_n.startswith(p_n + os.sep):
        return []
    return [p]


_notes_warned = False


def _warn_no_notes_root() -> None:
    global _notes_warned
    if _notes_warned:
        return
    _notes_warned = True
    try:
        entry = {
            'timestamp': _iso_now(), 'level': 'warn', 'module': 'tenant-read-guard',
            'message': 'notes root unresolved: no PA_NOTES_ROOT/PA_KB_SOURCES_PATH/OBSIDIAN_BRIEFS_DIR; notes tree not denied',
            'refId': 's-' + secrets.token_hex(6),
        }
        pa = _pa_home()
        pa.mkdir(parents=True, exist_ok=True)
        with open(pa / 'app.log.jsonl', 'a', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(entry) + '\n')
    except Exception:
        pass


def _iso_now() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


def _append_log(pa_home: Path, tool_name: str, target: str, session_id: str,
                role: str | None = None) -> None:
    """One deterministic JSONL line per denial — the log.ts top-level shape
    the whole hook family appends to (see core-mutation-guard._append_log).
    `role` tags the acting session class when it is not the default armed
    member (WP-19: the operator arm logs role: 'operator'). Swallowed on
    failure: the block itself (exit 2) must never depend on the log write."""
    try:
        entry = {
            'timestamp': _iso_now(),
            'level': 'warn',
            'module': 'tenant-read-guard',
            'message': 'tenant read denied',
            'refId': 's-' + secrets.token_hex(6),
            'path': target[:MAX_LOGGED_PATH],
            'toolName': tool_name,
            'hookSessionId': session_id,
            'dispatchId': os.environ.get(DISPATCH_ID_ENV),
        }
        if role:
            entry['role'] = role
        pa_home.mkdir(parents=True, exist_ok=True)
        with open(pa_home / 'app.log.jsonl', 'a', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(entry) + '\n')
    except Exception:
        pass


def _is_member() -> bool:
    return os.environ.get(ROLE_ENV) == 'member'


def _tenant_id() -> str:
    return (os.environ.get(TENANT_ENV) or '').strip()


def _task_ids() -> list:
    raw = os.environ.get(TASK_IDS_ENV) or ''
    return [t.strip() for t in raw.split(',') if t.strip()]


def _resolve_path(raw_path: str, cwd: str):
    """Absolute-or-relative input -> resolved absolute string, or None when
    resolution itself fails (fail-open on that input)."""
    # Pass 8 of the leak-fence code recheck (2026-11-23): the file tools
    # expand `~` and accept the Git Bash `/c/...` spelling, so the guard must
    # too — otherwise both resolve RELATIVE to the cwd, outside every root,
    # and the operator's files are reached unchecked.
    if raw_path.startswith('~'):
        raw_path = os.path.expanduser(raw_path)
    if os.name == 'nt' and len(raw_path) >= 3 and raw_path[0] == '/' and raw_path[1].isalpha() \
            and raw_path[2] == '/':
        raw_path = raw_path[1].upper() + ':' + raw_path[2:]
    p = Path(raw_path)
    if not p.is_absolute():
        p = Path(cwd or os.getcwd()) / raw_path
    try:
        return str(p.resolve())
    except Exception:
        return None


def _rel_under(root: Path, resolved: str):
    """Normcased root-relative forward-slash path, or None when outside."""
    r_n = _norm(str(root))
    p_n = _norm(resolved)
    if not (p_n == r_n or p_n.startswith(r_n + os.sep)):
        return None
    return (str(root) and resolved[len(str(root)):].lstrip('/\\') or '.').replace('\\', '/')


def _first_segment(rel: str) -> str:
    return rel.replace('\\', '/').split('/', 1)[0]


def _matches_dir(rel_n: str, prefix: str) -> bool:
    """Prefix-exact dir match that also catches the dir NODE itself (a tool
    Read/Grep/Glob of the bare directory path, no trailing slash). A sibling
    like `logsx` never matches."""
    p = _norm(prefix)
    return rel_n.startswith(p) or rel_n == p.rstrip('/\\')


def _basename(rel: str) -> str:
    return rel.replace('\\', '/').rsplit('/', 1)[-1]


def _first_segment_under(rel_n: str, prefix: str) -> str:
    p = _norm(prefix)
    rest = rel_n[len(p):] if rel_n.startswith(p) else ''
    return rest.replace('\\', '/').lstrip('/').split('/', 1)[0]


def _own_tenant_segment(rel_n: str, prefix: str, tenant: str) -> bool:
    seg = _first_segment_under(rel_n, prefix)
    if '.' not in seg:
        return False
    _lane, rest = seg.split('.', 1)
    t = _norm(tenant)
    return rest == t or rest.startswith(t + '.')


def _own_task_segment(rel_n: str, prefix: str, task_id: str) -> bool:
    seg = _first_segment_under(rel_n, prefix)
    return seg == task_id or seg.startswith(task_id + '.')


def _is_member_owned(rel_n: str) -> bool:
    """True for the bare 'spaces/members' node, anything under SPACES_MEMBERS_PREFIX, and any
    path under a TENANT_ALLOW_PREFIXES prefix whose FIRST segment under it contains
    MEMBER_SEGMENT_MARK. Positive match only: an unknown shape stays OPEN for the operator."""
    r_n = _norm(rel_n)
    if r_n == _norm(SPACES_MEMBERS_PREFIX).rstrip('/\\'):
        return True
    if _matches_dir(r_n, SPACES_MEMBERS_PREFIX):
        return True
    for prefix in TENANT_ALLOW_PREFIXES:
        if _matches_dir(r_n, prefix):
            if MEMBER_SEGMENT_MARK in _first_segment_under(r_n, prefix):
                return True
    return False


def _has_token(cmd_n: str, token: str) -> bool:
    """Token present as a whole word - not inside a longer id."""
    if not token:
        return False
    return re.search('(?<![A-Za-z0-9_-])' + re.escape(token) + '(?![A-Za-z0-9_-])', cmd_n) is not None


def _pa_denial(rel: str, resolved: str) -> bool:
    """True when a pa_home-relative path hits the deny list (after any
    allowance). All comparisons normcased."""
    rel_n = _norm(rel)
    resolved_n = _norm(resolved)
    if rel_n in {_norm(p) for p in PA_EXACT_FILES}:
        return True
    if rel_n.startswith(_norm(PROFILE_HISTORY_PREFIX)):
        return True
    if _first_segment(rel_n).startswith(TELEGRAM_STORE_PREFIX):
        return True
    # recall index: recall.sqlite plus -wal/-shm/.bak-* siblings (the Bash
    # layer's substring match on 'recall.sqlite' covers the same set).
    if _first_segment(rel_n).startswith(RECALL_INDEX_PREFIX):
        return True
    # Default-deny by SHAPE: every database file DIRECTLY under PA_HOME
    # (`*.sqlite*`: -wal/-shm/.bak-* siblings and future ones). A file in a
    # subdirectory (voice-inbox/ledger.sqlite - her own task scripts query it
    # under the Bash tenant_id allowance) has a '/' in its relative path and
    # is NOT caught here.
    if '/' not in rel_n.replace('\\', '/') and TOP_LEVEL_DB_MARK in rel_n:
        return True
    if (rel_n.startswith(_norm(ROUTE_QUEUE_DIR))
            and _basename(rel_n).startswith(ROUTE_QUEUE_NAME_PREFIX)
            and rel_n.endswith(ROUTE_QUEUE_SUFFIX)):
        return True
    # Knowledge spaces (WP-3), BEFORE the tenant allowances: common is
    # member read-only (allowed here — the write denial lives in the
    # file-tool layer), members/<id> opens for the EXACT segment id only,
    # everything else under spaces/ is operator-only.
    if _matches_dir(rel_n, SPACES_PREFIX):
        if _matches_dir(rel_n, SPACES_COMMON_PREFIX):
            return False
        if _matches_dir(rel_n, SPACES_MEMBERS_PREFIX):
            tenant = _tenant_id()
            seg = _first_segment_under(rel_n, SPACES_MEMBERS_PREFIX)
            return not (tenant and seg != '' and seg == _norm(tenant))
        return True
    for prefix in TENANT_ALLOW_PREFIXES:
        if _matches_dir(rel_n, prefix):
            tenant = _tenant_id()
            # The allow-exception rule: the FIRST path segment under the
            # prefix is `<lane>.<her tenant id>[.ext]` - an EXACT segment
            # match, never a substring (id `t-16500000014` must not open
            # `t-1650000001448`'s files). Fail-closed.
            return not (tenant and _own_tenant_segment(rel_n, prefix, tenant))
    for prefix in TASK_ID_ALLOW_PREFIXES:
        if _matches_dir(rel_n, prefix):
            ids = [_norm(t) for t in _task_ids()]
            return not any(t and _own_task_segment(rel_n, prefix, t) for t in ids)
    for prefix in PA_DIR_PREFIXES:
        if _matches_dir(rel_n, prefix):
            return True
    return False


def _claude_denial(rel: str) -> bool:
    rel_n = _norm(rel)
    if rel_n in {_norm(p) for p in CLAUDE_EXACT_FILES}:
        return True
    for prefix in CLAUDE_DIR_PREFIXES:
        if _matches_dir(rel_n, prefix):
            return True
    return False


def _repo_denial(rel: str) -> bool:
    rel_n = _norm(rel)
    if rel_n in {_norm(p) for p in REPO_EXACT_FILES}:
        return True
    for prefix in REPO_DIR_PREFIXES:
        if _matches_dir(rel_n, prefix):
            return True
    return False


def _root(p) -> Path:
    """A deny-list root as the SAME resolved spelling targets get (targets
    are always `.resolve()`d — a junction/symlink root left unresolved would
    never match, failing the whole fence open). Fail-soft to the raw path."""
    try:
        return Path(p).resolve()
    except Exception:
        return Path(p)


def _denial_for_resolved(resolved: str):
    """The denial reason for a resolved path, or None when allowed."""
    # 1. The claude CLI home (operator transcripts + brain records).
    rel = _rel_under(_root(CLAUDE_HOME), resolved)
    if rel is not None and rel != '.' and _claude_denial(rel):
        return 'operator CLI home'
    # 2. Repo-private surfaces.
    rel = _rel_under(_root(REPO_ROOT), resolved)
    if rel is not None and rel != '.' and _repo_denial(rel):
        return 'repo-private surface'
    # 2b. The operator's notes tree (whole, root node included).
    notes = _notes_roots()
    if not notes:
        _warn_no_notes_root()
    for nr in notes:
        if _rel_under(_root(nr), resolved) is not None:
            return "operator's notes"
    # 2c. The operator's profile root (whole, root node included).
    for pr in _profile_roots():
        if _rel_under(_root(pr), resolved) is not None:
            return "operator's profile"
    # 3. PA_HOME.
    rel = _rel_under(_root(_pa_home()), resolved)
    if rel is not None and rel != '.' and _pa_denial(rel, resolved):
        return "operator's personal data"
    return None


# Recursive search tools: Grep returns the CONTENTS of every file under its
# root, Glob the names. A search rooted at an ANCESTOR of a denied surface
# (PA_HOME, ~/.pa/data, ~/.pa/voice-inbox, the claude home, the repo root,
# the home dir, a drive root) reads the denied files beneath it although the
# root itself is on no deny list (leak-fence code recheck, 2026-11-23).
SEARCH_TOOLS = {'Grep', 'Glob'}


def _denied_anchor_paths():
    """Absolute normcased paths of every denied surface — the anchors an
    ancestor-rooted search must not cover."""
    pa = _root(_pa_home())
    anchors = []
    for rel in PA_EXACT_FILES + PA_DIR_PREFIXES + TENANT_ALLOW_PREFIXES + TASK_ID_ALLOW_PREFIXES:
        anchors.append(pa / rel.rstrip('/'))
    # WP-3: a search rooted at spaces/ or spaces/members/ (an ancestor of
    # the other members' dirs and of the approvals file) must be denied; one
    # rooted at her own dir or at spaces/common covers neither and stays open.
    anchors.append(pa / SPACES_MEMBERS_PREFIX.rstrip('/'))
    anchors.append(pa / 'spaces/approvals.json')
    anchors.append(pa / PROFILE_HISTORY_PREFIX)
    anchors.append(pa / (ROUTE_QUEUE_DIR + ROUTE_QUEUE_NAME_PREFIX + ROUTE_QUEUE_SUFFIX))
    anchors.append(pa / (TELEGRAM_STORE_PREFIX + 'store'))  # top-level frozen stores
    ch = _root(CLAUDE_HOME)
    for rel in CLAUDE_DIR_PREFIXES + CLAUDE_EXACT_FILES:
        anchors.append(ch / rel.rstrip('/'))
    rr = _root(REPO_ROOT)
    for rel in REPO_DIR_PREFIXES + REPO_EXACT_FILES:
        anchors.append(rr / rel.rstrip('/'))
    for nr in _notes_roots() + _profile_roots():
        anchors.append(_root(nr))
    return [_norm(str(a)) for a in anchors]


def _search_covers_denied(resolved: str) -> bool:
    """True when `resolved` is a STRICT ancestor of a denied surface (equality
    is the per-path check's job)."""
    r_n = _norm(resolved).rstrip('/\\')
    prefix = r_n + os.sep
    return any(a.startswith(prefix) for a in _denied_anchor_paths())


def _check_file_tool(payload: dict) -> int:
    tool_input = payload.get('tool_input') or {}
    tool = payload.get('tool_name')
    raw = None
    for key in ('file_path', 'path', 'notebook_path'):
        v = tool_input.get(key)
        if isinstance(v, str) and v:
            raw = v
            break
    if raw is None:
        # A path-less Grep/Glob searches the session cwd.
        if tool not in SEARCH_TOOLS:
            return 0
        raw = payload.get('cwd') or os.getcwd()
    resolved = _resolve_path(raw, payload.get('cwd') or os.getcwd())
    if resolved is None:
        return _fail_closed('path could not be resolved')
    # WP-3: spaces/common is READ-ONLY for a member - every mutation tool is
    # refused at the boundary (the dir node itself included), same refusal
    # text and log line as every other denial. The publisher rewrites the
    # folder whole every run, so a member write would be silently lost.
    reason = None
    if tool in WRITE_TOOLS and _rel_under(
            _root(_pa_home() / SPACES_COMMON_PREFIX.rstrip('/')), resolved) is not None:
        reason = 'spaces/common is read-only'
    if reason is None:
        reason = _denial_for_resolved(resolved)
    if reason is None and tool in SEARCH_TOOLS and _search_covers_denied(resolved):
        reason = 'search over operator files'
    if reason is None:
        return 0
    session_id = str(payload.get('session_id') or '')
    _append_log(_pa_home(), payload.get('tool_name') or 'Read', resolved, session_id)
    sys.stderr.write(DENY_TEMPLATE.format(path=resolved) + '\n')
    return 2


# A command may spell a path with either separator on any OS (cmd / PowerShell
# `%USERPROFILE%\.pa\x`, pwsh on POSIX): the Bash layer denies BOTH, never
# just the host's own. Items are normcased, so on Windows both fold to the
# same string (deduped or harmlessly repeated).
_BASH_SEPS = ('/', '\\')


def _bash_denied_strings():
    """(normcased-string, class) pairs covering every denied path, in both
    absolute and `~`-expanded spellings. Best-effort by design."""
    items = []
    pa = _pa_home()
    home_spells = _pa_home_spells(pa)
    seen = set()

    def add_rel(rel, klass):
        for base in home_spells:
            for sep in _BASH_SEPS:
                # The home-variable bases carry a `/` (`%USERPROFILE%/.pa`): fold it
                # to the same separator so `%USERPROFILE%\.pa\x` matches whole.
                for b in dict.fromkeys((base, base.replace('/', sep))):
                    s = _norm(b + sep + rel.replace('/', sep))
                    if s not in seen:
                        seen.add(s)
                        items.append((s, klass))

    for rel in PA_EXACT_FILES:
        add_rel(rel, 'db' if rel in _DB_FILES else 'other')
    for prefix in PA_DIR_PREFIXES:
        add_rel(prefix, 'other')
    for prefix in TENANT_ALLOW_PREFIXES:
        add_rel(prefix, 'lane-brain')
    for prefix in TASK_ID_ALLOW_PREFIXES:
        add_rel(prefix, 'files')
    # WP-3: members' dirs keep the declared substring residual - denied
    # WITHOUT her member token (the Bash layer cannot tell read from write;
    # the publisher rewrites spaces/common whole, and the file-tool layer
    # owns that write denial). approvals/asks/proposals: no allow-out.
    add_rel(SPACES_MEMBERS_PREFIX, 'lane-brain')
    add_rel('spaces/approvals.json', 'other')
    add_rel('spaces/approval-asks.json', 'other')
    add_rel('spaces/proposals', 'other')
    add_rel(PROFILE_HISTORY_PREFIX, 'other')
    # NOTE: route-queue*.jsonl is a filename SHAPE, not a fixed string — the
    # Bash layer deliberately does not approximate it with the whole
    # voice-inbox/ dir (that would deny her own task files/answers too); the
    # file-tool layer catches Reads of it exactly.

    # The claude home in every spelling a command can carry — absolute AND
    # `~/.claude` (pass 7 of the leak-fence code recheck, 2026-11-23: only
    # the absolute form was matched, so `cat ~/.claude/projects/...` passed).
    for ch_spell in _claude_home_spells():
        ch_n = _norm(ch_spell)
        for sep in _BASH_SEPS:
            for cb in dict.fromkeys((ch_n, ch_n.replace('/', sep))):
                items.append((_norm(cb + sep + 'projects' + sep), 'other'))
                items.append((_norm(cb + sep + 'brain' + sep), 'other'))
                for rel in CLAUDE_EXACT_FILES:
                    items.append((_norm(cb + sep + rel.replace('/', sep)), 'other'))

    # The notes tree in every spelling (absolute both separators + MSYS).
    # Any mention denies — no allow-out, no sub-path distinction.
    for nroot in _notes_roots() + _profile_roots():
        for nr in _with_msys(str(nroot)) + _with_msys(nroot.as_posix()):
            items.append((_norm(nr), 'other'))

    for rr in _with_msys(str(REPO_ROOT)):
        rr_n = _norm(rr)
        for sep in _BASH_SEPS:
            for prefix in REPO_DIR_PREFIXES:
                items.append((_norm(rr_n + sep + prefix.replace('/', sep)), 'other'))
            for rel in REPO_EXACT_FILES:
                items.append((_norm(rr_n + sep + rel.replace('/', sep)), 'other'))
    return items


def _bash_bare_dir_strings():
    """Normcased directory paths a command must not name BARE (the string
    ends right there — no file below it): PA_HOME itself, its ancestors of
    denied files (data/, voice-inbox/), every denied directory, and the
    claude home + its denied dirs. A bare directory is the root of a
    recursive reach (`grep -r`, `rg`, `ls`, `findstr /s`) over every denied
    file beneath it, although the string names no denied file path
    (leak-fence code recheck, 2026-11-23). A path that CONTINUES below the
    dir (her own `topic-brains/0_0.t-<id>`, a script under the repo) is not
    bare and is judged by the per-path classes."""
    pa = _pa_home()
    home_spells = _pa_home_spells(pa)
    rels = ['', 'data', 'voice-inbox',
            # WP-3: the bare spaces nodes (a bare dir is a recursive reach
            # over the other members' dirs and the operator's approvals file
            # beneath them); spaces/common stays OFF the list - it is
            # member-readable.
            'spaces', 'spaces/members']
    rels += [p.rstrip('/') for p in PA_DIR_PREFIXES + TENANT_ALLOW_PREFIXES + TASK_ID_ALLOW_PREFIXES]
    out = set()
    for base in home_spells:
        for rel in rels:
            out.add(_norm(base + ('/' + rel if rel else '')))
    for ch in _claude_home_spells():
        for rel in ('',) + tuple(p.rstrip('/') for p in CLAUDE_DIR_PREFIXES):
            out.add(_norm(ch + ('/' + rel if rel else '')))
    return sorted(out, key=len, reverse=True)


def _with_msys(path_str: str):
    """An absolute Windows path plus its Git Bash (MSYS) spelling —
    `C:/Users/x` (or its backslash form) is also written `/c/Users/x` by a
    worker in Claude Code's Bash tool (pass 7 of the leak-fence code
    recheck, 2026-11-23). A non-drive path is returned alone."""
    s = path_str.replace(os.sep, '/').replace('\\', '/')
    if len(s) > 2 and s[1] == ':' and s[0].isalpha():
        return (path_str, '/' + s[0].lower() + s[2:])
    return (path_str,)


# The user home as a command may spell it through a variable (bash, cmd,
# PowerShell) or the tilde — pass 9 of the leak-fence code recheck,
# 2026-11-23. Matching is on the normcased command text, so case and
# separator differences fold.
_HOME_VAR_SPELLS = ('~', '$HOME', '${HOME}', '$USERPROFILE', '${USERPROFILE}',
                    '%USERPROFILE%', '$env:USERPROFILE')
_PA_HOME_VAR_SPELLS = ('$PA_HOME', '${PA_HOME}', '%PA_HOME%', '$env:PA_HOME')


def _pa_home_spells(pa):
    """PA_HOME as a command may spell it: absolute (+ MSYS), the
    home-relative absolute (+ MSYS), `<home var>/.pa` and the PA_HOME
    variable itself."""
    return (_with_msys(str(pa)) + _with_msys(str(Path.home() / '.pa'))
            + tuple(h + '/.pa' for h in _HOME_VAR_SPELLS) + _PA_HOME_VAR_SPELLS)


def _claude_home_spells():
    """The claude home as a command may spell it: the pinned absolute path
    (+ MSYS) and `<home var>/.claude` (the PA_HOME list's twin)."""
    return _with_msys(str(CLAUDE_HOME)) + tuple(h + '/.claude' for h in _HOME_VAR_SPELLS)


# A bare dir string ends at end-of-command or a shell delimiter, optionally
# after ONE trailing separator.
_BARE_END = r'[\\/]?(?=$|[\s"\';|&)<>`])'


def _bash_names_top_level_db(cmd_n: str) -> bool:
    """A command naming `<PA_HOME>/<name>.sqlite*` - a database file directly
    under PA_HOME (any spelling of PA_HOME). The name part excludes path
    separators, so `<PA_HOME>/voice-inbox/ledger.sqlite` never matches."""
    name = r'''[^/\\\s"';|&)<>`]*\.sqlite'''
    for base in _pa_home_spells(_pa_home()):
        pat = re.escape(_norm(base + '/')) + name
        if re.search(pat, cmd_n):
            return True
    return False


def _bash_names_bare_denied_dir(cmd_n: str) -> bool:
    for s in _bash_bare_dir_strings():
        if re.search(re.escape(s) + _BARE_END, cmd_n):
            return True
    return False


# ---- Member repo-script / pa CLI allowlist (member CLI deny wave, 2026-11-23) ----
#
# A member worker shares the operator's machine: any `pa` subcommand or repo
# script can read the operator's stores. The Bash layer therefore denies, for
# members, (a) every `pa` / `pa.js` invocation (the CLI has its own in-process
# deny-by-default, pa/src/lib/member-cli-gate.ts - this is the backstop for
# spellings that never reach it) and (b) RUNNING any file under the
# repo root except the scripts the member rules teach. Reading a script (cat,
# grep) is not running it and stays out of scope. The lexer below is
# quote-aware so summary text like "...; pa notify..." never reads as a
# command.

# Repo-relative scripts a member may RUN: the ones the member rules teach.
# condition_resume.py is tenant-scoped by design (WP-8 member filter).
# screencast_bridge.mjs (member capabilities wave, 2026-11-30) refuses, in
# member mode, any task outside PA_VOICE_INBOX_TASK_IDS and any stream without
# a pinned --target-id. task_blocker_ask.py stays OUT: its --screenshot copy
# would put any readable file into the member's task attachments.
MEMBER_ALLOWED_REPO_SCRIPTS = (
    'projects/voice-inbox/scripts/task_complete.py',
    'projects/voice-inbox/scripts/task_telemetry.py',
    'projects/voice-inbox/scripts/task_input.py',
    'projects/voice-inbox/scripts/task_request.py',
    'projects/voice-inbox/scripts/check_routed_work.py',
    'projects/reminders/condition_resume.py',
    'projects/voice-inbox/scripts/screencast_bridge.mjs',
)

CLI_DENY_TEMPLATE = DENY_TEMPLATE

_PA_NAMES = ('pa', 'pa-cli')
_PA_SCRIPT_BASENAMES = ('pa.js', 'pa-cli.js', 'pa.mjs')

# The `pa` subcommand shapes a member may run (member capabilities wave,
# 2026-11-30). Mirror of pa/src/lib/member-cli-gate.ts MEMBER_CLI_ALLOWLIST -
# pa/tests/member-cli-gate.test.ts reads this tuple and pins the two equal.
# The CLI re-checks every argument in-process (own task, own tenant, own
# notes folder); this layer admits only the shape, and re-reads the command a
# `pa run-tracked ... -- <command>` would run.
MEMBER_PA_SUBCOMMANDS = ('browser ensure', 'ping', 'run-tracked', 'watch add')
_WRAPPERS = ('env', 'command', 'exec', 'nohup', 'time', 'builtin', 'sudo', 'start',
             'call', 'nice', 'setsid', 'stdbuf', 'xargs', 'timeout', 'then', 'else',
             'elif', 'do', 'if', 'while', 'until', '!', '{', '}', 'eval',
             # verifier 2026-11-23: command-string re-entry verbs (bash eval,
             # PowerShell iex / Invoke-Expression, watch, wsl, runas,
             # parallel, ionice/chrt/taskset) - their arguments ARE a command.
             'iex', 'invoke-expression', 'watch', 'wsl', 'runas', 'parallel',
             'ionice', 'chrt', 'taskset', 'doas')
_PY_RE = re.compile(r'^(?:python(?:\d+(?:\.\d+)*)?|pythonw|py)$')
_SHELLS = ('bash', 'sh', 'zsh', 'dash', 'ksh')
_NODEISH = ('node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node')
_PKG_RUNNERS = ('npm', 'npx', 'pnpm', 'yarn', 'uv', 'uvx', 'pipx', 'bunx', 'pnpx')
# Interpreter args that only print version/help (never read a program).
_INFO_ARGS = ('--version', '-V', '-VV', '--help', '-h', '-?', '/?')
_SCRIPT_EXTS = ('.py', '.pyw', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.ps1',
                '.sh', '.bash', '.cmd', '.bat')
# The fence's own discriminators and the code-injection knobs (verifier
# 2026-11-23, spec C32/H24): the in-process fences (pa CLI gate,
# condition_resume.py, the member task-script self-checks, the vault
# scripts) key on these env vars, so a member command that SETS, UNSETS or
# OVERRIDES one in ANY form is refused - `VAR=x cmd`, `env VAR=` / `env -u`,
# export/set/setx/unset, `$env:VAR=`, `Remove-Item env:VAR`,
# `[Environment]::SetEnvironmentVariable`, `cmd /c "set VAR=.."`,
# `${VAR:=x}`, `os.environ[...]` in inline code, a PYTHONPATH/NODE_OPTIONS
# preload. A plain READ expansion (`$VAR`, `${VAR}`, `%VAR%`, `$env:VAR`
# not followed by an assignment) is stripped first and stays allowed; every
# other mention of the name is treated as a write. Case-insensitive
# (Windows env names are).
_FENCE_ENV_NAMES = (
    r'(?:PA_WORKER_[A-Z0-9_]*|PA_VOICE_INBOX_[A-Z0-9_]*|PA_OPERATOR_USER_ID'
    r'|PA_TASK_COMPLETE_SCRIPT|PA_HOME|PA_CONDITION_RESUME_[A-Z0-9_]*|NODE_OPTIONS|NODE_PATH'
    r'|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PYTHONUSERBASE|PYTHONINSPECT'
    r'|PA_MEMBER_SPACE_DIR|PA_BROWSER_CHROME_PATH|PA_BROWSER_CDP_PORT|VOICE_INBOX_PORT)')
_FENCE_ENV_RE = re.compile(r'(?i)(?<![A-Za-z0-9_])' + _FENCE_ENV_NAMES + r'(?![A-Za-z0-9_])')
# Wiping the WHOLE environment removes the fence variables without naming
# them: `env -i` / `env -` / `env --ignore-environment`, bash `exec -c`,
# PowerShell `Start-Process -UseNewEnvironment`, `Remove-Item env:*`,
# `Clear-Item env:`, `Get-ChildItem env: | Remove-Item`.
_ENV_WIPE_RE = re.compile(
    r'(?i)(?<![\w-])env(?:\.exe)?\s+'
    r'(?:(?:-u|--unset|-C|--chdir|-S|--split-string)\s+\S+\s+|-[^\s]*\s+|[A-Za-z_]\w*=\S*\s+)*?'
    r'(?:-[a-z0-9]*i[a-z0-9]*\b|--ignore-environment\b|-(?=\s|$))'
    r'|(?<![\w-])exec\s+-\w*c'
    r'|-UseNewEnvironment\b'
    r'|(?:Remove-Item|Clear-Item|ri|rm|del|erase|rp)\s+(?:-\w+\s+)*(?:-Path\s+)?env:'
    r'|env:\\?\*?\s*\|\s*(?:Remove-Item|ri|rm|del|Clear-Item)')
_FENCE_ENV_READ_RE = re.compile(
    r'(?i)\$\{' + _FENCE_ENV_NAMES + r'\}'
    r'|%' + _FENCE_ENV_NAMES + r'%'
    r'|\$(?:env:)?' + _FENCE_ENV_NAMES + r'(?![A-Za-z0-9_])(?!\s*=(?!=))')
_ASSIGN_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=')
_UNEXPANDABLE = ('$', '`', '%', '*', '?')
_MAX_DEPTH = 6


class _Unparseable(Exception):
    pass


def _find_close(text: str, i: int, open_c: str, close_c: str) -> int:
    """Index of the matching close for text[i] == open_c (quote-naive depth
    count); len(text) when unterminated."""
    depth = 0
    n = len(text)
    while i < n:
        c = text[i]
        if c == '\\':
            i += 2
            continue
        if c == open_c:
            depth += 1
        elif c == close_c:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return n


_HEREDOC_DELIM_RE = re.compile(r"""(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))""")


def _lex(text: str):
    """Split a shell command string into ([{'w': [words], 'h': heredoc|None}],
    [nested substitution texts]). Quote-aware; operators outside quotes
    separate commands; redirection targets are dropped."""
    cmds, subs = [], []
    cur, word = [], None
    skip_next = False
    pending_h = []  # [[delim, cmd_dict|None]] awaiting the next newline
    i, n = 0, len(text)

    def end_word():
        nonlocal word, skip_next
        if word is None:
            return
        w = ''.join(word)
        word = None
        if skip_next:
            skip_next = False
            return
        cur.append(w)

    def end_cmd():
        end_word()
        if cur:
            d = {'w': list(cur), 'h': None}
            cmds.append(d)
            for p in pending_h:
                if p[1] is None:
                    p[1] = d
            cur.clear()

    def add(s):
        nonlocal word
        if word is None:
            word = []
        word.append(s)

    while i < n:
        c = text[i]
        if c == '\\':
            nx = text[i + 1] if i + 1 < n else ''
            if nx == '\n':
                i += 2
                continue
            if nx and nx in '"\'\\ $;&|<>()`':
                add(nx)
                i += 2
            else:
                add('\\')
                i += 1
            continue
        if c == "'":
            j = text.find("'", i + 1)
            if j < 0:
                j = n
            add(text[i + 1:j])
            i = j + 1
            continue
        if c == '"':
            j = i + 1
            buf = []
            while j < n and text[j] != '"':
                d = text[j]
                if d == '\\' and j + 1 < n and text[j + 1] in '"\\$`':
                    buf.append(text[j + 1])
                    j += 2
                    continue
                if d == '$' and j + 1 < n and text[j + 1] == '(':
                    k = _find_close(text, j + 1, '(', ')')
                    subs.append(text[j + 2:k])
                    buf.append(text[j:k + 1])
                    j = k + 1
                    continue
                if d == '`':
                    k = text.find('`', j + 1)
                    if k < 0:
                        k = n
                    subs.append(text[j + 1:k])
                    buf.append(text[j:k + 1])
                    j = k + 1
                    continue
                buf.append(d)
                j += 1
            add(''.join(buf))
            i = j + 1
            continue
        if c == '$' and i + 1 < n and text[i + 1] == '(':
            k = _find_close(text, i + 1, '(', ')')
            subs.append(text[i + 2:k])
            add(text[i:k + 1])
            i = k + 1
            continue
        if c == '`':
            k = text.find('`', i + 1)
            if k < 0:
                k = n
            subs.append(text[i + 1:k])
            add(text[i:k + 1])
            i = k + 1
            continue
        if c in '<>' and i + 1 < n and text[i + 1] == '(':
            k = _find_close(text, i + 1, '(', ')')
            subs.append(text[i + 2:k])
            i = k + 1
            continue
        if c == '<' and text.startswith('<<', i) and not text.startswith('<<<', i):
            j = i + 2
            if j < n and text[j] == '-':
                j += 1
            while j < n and text[j] in ' \t':
                j += 1
            m = _HEREDOC_DELIM_RE.match(text, j)
            end_word()
            if m:
                delim = m.group(1) or m.group(2) or m.group(3) or ''
                pending_h.append([delim, None])
                i = m.end()
            else:
                i = j
            continue
        if c in '<>':
            if word is not None and ''.join(word).isdigit():
                word = None
            else:
                end_word()
            i += 1
            while i < n and text[i] in '<>&|':
                i += 1
            skip_next = True
            continue
        if c in ';&|()':
            end_cmd()
            i += 1
            continue
        if c == '\n':
            end_cmd()
            i += 1
            if pending_h:
                for delim, d in pending_h:
                    body = []
                    while i < n:
                        e = text.find('\n', i)
                        line = text[i:n if e < 0 else e]
                        i = n if e < 0 else e + 1
                        if line.strip() == delim:
                            break
                        body.append(line)
                    if d is not None:
                        d['h'] = '\n'.join(body)
                pending_h = []
            continue
        if c in ' \t\r':
            end_word()
            i += 1
            continue
        if c == '#' and word is None:
            e = text.find('\n', i)
            i = n if e < 0 else e
            continue
        add(c)
        i += 1
    end_cmd()
    return cmds, subs


def _bare(name: str) -> str:
    b = name.replace('\\', '/').rsplit('/', 1)[-1].lower()
    for ext in ('.exe', '.cmd', '.bat', '.ps1'):
        if b.endswith(ext):
            return b[:-len(ext)]
    return b


def _unresolvable(s: str) -> bool:
    return any(t in s for t in _UNEXPANDABLE)


def _in_repo(resolved):
    return _rel_under(_root(REPO_ROOT), resolved) if resolved else None


def _is_absolute_spelling(raw: str) -> bool:
    return (os.path.isabs(raw) or raw.startswith('~')
            or (len(raw) >= 3 and raw[0] == '/' and raw[1].isalpha() and raw[2] == '/')
            or (len(raw) > 2 and raw[1] == ':'))


def _script_verdict(raw: str, cwd):
    """True = DENY (a pa entry point, or a repo file that is not allowlisted,
    or a path that cannot be proven to be outside the repo)."""
    if _bare(raw) in _PA_NAMES or raw.replace('\\', '/').rsplit('/', 1)[-1].lower() in _PA_SCRIPT_BASENAMES:
        return True
    if _unresolvable(raw):
        return True
    if '~' in raw[1:]:
        return True  # an 8.3 short-name spelling (PERSON~1) hides the repo prefix
    if not _is_absolute_spelling(raw) and cwd is None:
        return True  # relative path, cwd unknown: cannot prove it is outside the repo
    resolved = _resolve_path(raw, cwd or '')
    if resolved is None:
        return True
    rel = _in_repo(resolved)
    if rel is None:
        return False
    rel_n = _norm(rel).replace('\\', '/')
    for allowed in MEMBER_ALLOWED_REPO_SCRIPTS:
        if rel_n == _norm(allowed).replace('\\', '/'):
            return False
    return True


def _looks_like_path(a: str) -> bool:
    return ('/' in a or '\\' in a or a.startswith('.')
            or a.lower().endswith(_SCRIPT_EXTS))


def _cwd_in_repo_or_unknown(cwd) -> bool:
    return cwd is None or _in_repo(_resolve_path(cwd, cwd)) is not None


def _skip_flags(w):
    """Pop leading flags and the bare numeric values that follow them
    (`nice -n 5`, `watch -n 2`, `time -p`)."""
    while w and (w[0].startswith('-') or w[0].isdigit()):
        w.pop(0)


_HEX_RE = re.compile(r'^0[xX][0-9a-fA-F]+$')


def _strip_prefix(words, alts=None):
    """Drop leading assignments / wrappers / shell keywords; returns the rest.
    `alts` (a list) collects alternative readings the caller must ALSO judge
    (cmd's `start "title" prog`: the first word may be a window title)."""
    w = list(words)
    while w:
        a = w[0]
        if _ASSIGN_RE.match(a):
            w.pop(0)
            continue
        if _bare(a) in _WRAPPERS:
            name = _bare(a)
            w.pop(0)
            if name == 'env':
                while w and (w[0].startswith('-') or _ASSIGN_RE.match(w[0])):
                    flag = w.pop(0)
                    if flag in ('-u', '--unset', '-C', '-S', '--chdir', '--split-string') and w:
                        w.pop(0)
            elif name == 'timeout':
                while w and w[0].startswith('-'):
                    w.pop(0)
                if w:
                    w.pop(0)
            elif name in ('xargs', 'start', 'runas', 'taskset', 'chrt', 'stdbuf', 'parallel',
                          'sudo', 'doas'):
                # Flags (`-n 1`, `/user:x`, `-u root`), bare numbers / hex
                # masks and an empty window title all precede the program.
                while w:
                    a0 = w[0]
                    if a0.startswith(('-', '/')) and not _looks_like_path(a0[1:] or 'x'):
                        w.pop(0)
                        if name in ('sudo', 'doas') and a0 in ('-u', '-g', '-h', '-p', '-U', '-C', '-r', '-t') and w:
                            w.pop(0)
                    elif a0 == '' or a0.isdigit() or _HEX_RE.match(a0):
                        w.pop(0)
                    else:
                        break
                if name == 'start' and len(w) > 1 and alts is not None:
                    alts.append(list(w[1:]))
            else:
                _skip_flags(w)
            continue
        break
    return w


def _analyze_commands(text: str, state: dict, depth: int):
    """Return a denial reason (str) or None; state['cwd'] tracks cd."""
    if depth > _MAX_DEPTH:
        raise _Unparseable('nesting too deep')
    cmds, subs = _lex(text)
    for s in subs:
        r = _analyze_commands(s, state, depth + 1)
        if r:
            return r
    for d in cmds:
        r = _analyze_one(d, state, depth)
        if r:
            return r
    return None


def _runs(first: str, script: str, cwd):
    return (first + ' ' + script) if _script_verdict(script, cwd) else None


def _ps_param(al: str, full: str, short: tuple, min_len: int) -> bool:
    """PowerShell accepts any unambiguous parameter prefix (-f, -fi, -file;
    -enc, -encodedcommand)."""
    return al in short or (len(al) >= min_len and full.startswith(al))


def _check_value_paths(first, values, cwd):
    for v in values:
        if v and _looks_like_path(v) and _script_verdict(v, cwd):
            return first + ' ' + v
    return None


def _join(words) -> str:
    """Re-join lexed words into a command line, re-quoting any word that
    holds whitespace so a spaced path survives the second lexing as ONE word
    (`cmd /c python "D:/My Dir/x.py"` must not re-split into `D:/My`)."""
    out = []
    for w in words:
        if any(ch in w for ch in ' \t\n'):
            esc = (w.replace('\\', '\\\\').replace('"', '\\"')
                   .replace('$', '\\$').replace('`', '\\`'))
            out.append('"' + esc + '"')
        else:
            out.append(w)
    return ' '.join(out)


def _member_pa_verdict(first: str, rest: list, state: dict, depth: int):
    """A member `pa` invocation: None when its shape is one of
    MEMBER_PA_SUBCOMMANDS (a run-tracked command after `--` is analysed like
    any other command), else the denial reason."""
    if not rest:
        return first
    one = rest[0]
    two = one + ' ' + rest[1] if len(rest) > 1 else None
    if one not in MEMBER_PA_SUBCOMMANDS and (two is None or two not in MEMBER_PA_SUBCOMMANDS):
        return first + ' ' + one
    if one == 'run-tracked':
        # Walk the args exactly like run-tracked.ts parseRunTrackedArgs: a
        # value-taking option swallows the NEXT arg (even a `--`), so the
        # separator is the first `--` that is not an option value. Anything
        # else before it (positional, unknown flag) is not a shape we mirror.
        args = rest[1:]
        i = 0
        tail = None
        while i < len(args):
            a = args[i]
            if a == '--':
                tail = args[i + 1:]
                break
            if a == '--cwd' or a.startswith('--cwd='):
                # The CLI spawns the child in that dir, which this analysis
                # never applies; a member has no use for it, so refuse.
                return first + ' run-tracked (--cwd)'
            if a in ('--task', '--launched-by', '--label'):
                if i + 1 >= len(args):
                    return first + ' run-tracked (option without a value)'
                i += 2
                continue
            return first + ' run-tracked (unexpected argument before --)'
        if tail is None:
            return first + ' run-tracked (no -- before the command)'
        if not tail:
            return first + ' run-tracked (no command)'
        return _analyze_one({'w': tail, 'h': None}, state, depth + 1)
    return None


def _analyze_one(d: dict, state: dict, depth: int):
    alts = []
    words = _strip_prefix(d['w'], alts)
    for alt in alts:
        r = _analyze_one({'w': alt, 'h': None}, state, depth + 1)
        if r:
            return r
    if not words:
        return None
    first = words[0]
    # A whole command spelled as ONE word (`eval "pa recall x"`,
    # `watch "pa ..."`, `iex 'pa ...'`): re-read it as a command line.
    if any(ch in first for ch in ' \t\n'):
        r = _analyze_commands(first, state, depth + 1)
        if r:
            return r
        if _looks_like_path(first) and _script_verdict(first, state.get('cwd')):
            return first
        return _analyze_commands(_join(words[1:]), state, depth + 1) if len(words) > 1 else None
    name = _bare(first)
    rest = words[1:]
    cwd = state.get('cwd')
    if name in ('cd', 'pushd', 'chdir', 'set-location', 'sl'):
        tgt = next((a for a in rest if not a.startswith('-') or a == '-'), None)
        if tgt is None or tgt == '-' or _unresolvable(tgt) or (not _is_absolute_spelling(tgt) and cwd is None):
            state['cwd'] = None
        else:
            state['cwd'] = _resolve_path(tgt, cwd or '')
        return None
    if name in _PA_NAMES:
        return _member_pa_verdict(first, rest, state, depth)
    if name in ('start-process', 'saps'):
        # Start-Process -FilePath X -ArgumentList a,b: re-read as `X a b`.
        parts = []
        i = 0
        while i < len(rest):
            a = rest[i]
            al = a.lower()
            if al.startswith('-'):
                if any(_ps_param(al, f, (), 3) for f in ('-windowstyle', '-workingdirectory', '-verb',
                                                         '-redirectstandardoutput', '-redirectstandarderror',
                                                         '-redirectstandardinput', '-credential')):
                    i += 2
                    continue
                i += 1
                continue
            parts.extend(p for p in a.split(',') if p)
            i += 1
        return _analyze_commands(_join(parts), state, depth + 1) if parts else None
    if name == 'find':
        for i, a in enumerate(rest):
            if a in ('-exec', '-execdir', '-ok', '-okdir'):
                tail = []
                for b in rest[i + 1:]:
                    if b in (';', '+', '\\;'):
                        break
                    tail.append(b)
                r = _analyze_one({'w': tail, 'h': None}, state, depth + 1) if tail else None
                if r:
                    return r
        return None
    if _PY_RE.match(name):
        i = 0
        while i < len(rest):
            a = rest[i]
            if a == '-c':
                return None  # inline code: not analyzed (design residual, VERIFY doc)
            if a == '-':
                if d.get('h') is not None:
                    return None  # heredoc-fed program = inline code (same class as -c)
                return first + ' -'  # program read from input: cannot be checked
            if a in _INFO_ARGS:
                return None
            if a == '-m':
                mod = rest[i + 1] if i + 1 < len(rest) else ''
                if mod in ('runpy', 'pdb', 'cProfile', 'profile', 'trace', 'timeit') and i + 2 < len(rest):
                    nxt = rest[i + 2]
                    return _runs(first, nxt, cwd) if _looks_like_path(nxt) else None
                top = mod.split('.')[0]
                if top and _cwd_in_repo_or_unknown(cwd):
                    root = _root(REPO_ROOT)
                    if (root / top).exists() or (root / (top + '.py')).exists():
                        return first + ' -m ' + mod
                return None
            if a in ('-X', '-W', '-Q', '--check-hash-based-pycs'):
                i += 2
                continue
            if a.startswith('-') and len(a) > 1:
                if a.startswith('-c'):
                    return None  # -c<code> attached: inline code
                i += 1
                continue
            return _runs(first, a, cwd)
        # No program argument: python reads its program from input. A heredoc
        # body is inline code (same class as -c, left open by design); a pipe,
        # a here-string or `< file` is a program this layer cannot see.
        if d.get('h') is not None:
            return None
        return first + ' (program read from input)'
    if name in _NODEISH:
        i = 0
        inline = False
        while i < len(rest):
            a = rest[i]
            if a in _INFO_ARGS or a in ('-v',):
                return None
            if a in ('-e', '--eval', '-p', '--print'):
                inline = True
                i += 2
                continue
            if a in ('-r', '--require', '--import', '--loader', '--experimental-loader'):
                r = _check_value_paths(first, rest[i + 1:i + 2], cwd)
                if r:
                    return r
                i += 2
                continue
            if a.startswith(('--require=', '--import=', '--loader=', '--experimental-loader=', '-r=')):
                r = _check_value_paths(first, [a.split('=', 1)[1]], cwd)
                if r:
                    return r
                i += 1
                continue
            if a in ('--env-file', '--conditions', '-C', '--input-type'):
                i += 2
                continue
            if a == 'run' and name in ('deno', 'bun') and i + 1 < len(rest):
                i += 1
                continue
            if a.startswith('-'):
                i += 1
                continue
            if inline:
                return None  # args after inline code are its argv, not a program
            return _runs(first, a, cwd)
        if inline or d.get('h') is not None:
            return None  # inline code / heredoc-fed program (design residual)
        return first + ' (program read from input)'
    if name in _SHELLS:
        i = 0
        while i < len(rest):
            a = rest[i]
            if a.startswith('-') and not a.startswith('--') and 'c' in a[1:] and i + 1 < len(rest):
                return _analyze_commands(rest[i + 1], state, depth + 1)
            if a in _INFO_ARGS:
                return None
            if a in ('-o', '+o', '--rcfile', '--init-file'):
                i += 2
                continue
            if a.startswith(('-', '+')):
                i += 1
                continue
            return _runs(first, a, cwd)
        if d.get('h'):
            return _analyze_commands(d['h'], state, depth + 1)
        return first + ' (commands read from input)'
    if name == 'cmd':
        for i, a in enumerate(rest):
            if a.lower() in ('/c', '/k', '/r', '//c', '//k', '//r'):
                return _analyze_commands(_join(rest[i + 1:]), state, depth + 1)
        if any(a.lower() in _INFO_ARGS for a in rest):
            return None
        return first + ' (commands read from input)'
    if name in ('powershell', 'pwsh'):
        i = 0
        while i < len(rest):
            a = rest[i]
            al = a.lower().rstrip(':')
            if al in ('-command', '-c') or (len(al) >= 3 and '-command'.startswith(al) and al != '-co'):
                tail = _join(rest[i + 1:])
                if tail.strip() in ('', '-'):
                    return first + ' (commands read from input)'
                return _analyze_commands(tail, state, depth + 1)
            if _ps_param(al, '-encodedcommand', ('-e', '-ec', '-enc'), 3):
                import base64
                try:
                    dec = base64.b64decode(rest[i + 1]).decode('utf-16-le')
                except Exception:
                    raise _Unparseable('encoded command')
                return _analyze_commands(dec, state, depth + 1)
            if _ps_param(al, '-file', ('-f',), 3):
                return _runs(first, rest[i + 1] if i + 1 < len(rest) else '', cwd)
            if any(_ps_param(al, f, s, 4) for f, s in (
                    ('-executionpolicy', ('-ep', '-ex')), ('-workingdirectory', ('-wd',)),
                    ('-inputformat', ('-if', '-inp')), ('-outputformat', ('-of', '-o')),
                    ('-windowstyle', ('-w',)), ('-configurationname', ('-config',)),
                    ('-settingsfile', ('-settings',)), ('-psconsolefile', ()), ('-version', ('-v',)))):
                i += 2
                continue
            if a.startswith('-'):
                if al in ('-help', '-?', '/?'):
                    return None
                i += 1
                continue
            return _analyze_commands(_join(rest[i:]), state, depth + 1)
        return first + ' (commands read from input)'
    if name in ('source', '.'):
        return _runs(first, rest[0], cwd) if rest else None
    if name in _PKG_RUNNERS:
        for a in rest:
            if _bare(a) in _PA_NAMES:
                return first + ' ' + a
        r = _check_value_paths(first, [a for a in rest if not a.startswith('-')], cwd)
        if r:
            return r
        for k, a in enumerate(rest):
            if a in ('run', 'exec', 'x', 'dlx') and k + 1 < len(rest):
                r = _analyze_one({'w': rest[k + 1:], 'h': None}, state, depth + 1)
                if r:
                    return r
                break
        if name in ('npx', 'pnpm', 'yarn', 'npm', 'bunx', 'pnpx') and rest and _cwd_in_repo_or_unknown(cwd):
            return first + ' ' + ' '.join(rest[:2])
        return None
    if '/' in first or '\\' in first or first.startswith('.'):
        return first if _script_verdict(first, cwd) else None
    return None


# Name-building forms: the squeezed-copy fence is text-level, so a member can
# assemble a fenced name at run time (`PA_$(true)HOME`, `P{A_HOME,}`,
# PA_`true`HOME, PA_$'HOME'). Deny by shape: an assignment / export / unset /
# env / declare-family word whose NAME carries `$ { } [ `` ` `` is refused;
# dynamic VALUES stay allowed.
_NAME_BUILD_CHARS = ('$', '{', '}', '[', '`')
_DECL_WORDS = frozenset(('export', 'unset', 'declare', 'typeset', 'readonly', 'local'))
_CMD_PREFIX_WORDS = frozenset((
    '{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'command',
    'builtin', 'exec', 'nohup', 'sudo', 'xargs', 'nice', 'setsid'))
_SHELL_WORDS = frozenset(('eval', 'bash', 'sh', 'zsh', 'dash', 'ksh'))


def _shape_lex(command: str):
    """Splits a shell string into commands -> raw words, keeping quotes and
    `$(..)` / `${..}` / backtick spans inside their word."""
    cmds, words, cur = [], [], []
    stack = []
    n, i = len(command), 0

    def end_word():
        if cur:
            words.append(''.join(cur))
            del cur[:]

    def end_cmd():
        end_word()
        if words:
            cmds.append(list(words))
            del words[:]

    while i < n:
        c = command[i]
        top = stack[-1] if stack else None
        nxt = command[i + 1] if i + 1 < n else ''
        if top == "'":
            cur.append(c)
            if c == "'":
                stack.pop()
            i += 1
            continue
        if c == '\\' and i + 1 < n:
            cur.append(c + nxt)
            i += 2
            continue
        if c == '$' and nxt in ('(', '{'):
            stack.append(')' if nxt == '(' else '}')
            cur.append(c + nxt)
            i += 2
            continue
        if c == '`':
            cur.append(c)
            if top == '`':
                stack.pop()
            else:
                stack.append('`')
            i += 1
            continue
        if top == '"':
            cur.append(c)
            if c == '"':
                stack.pop()
            i += 1
            continue
        if c in ('"', "'"):
            stack.append(c)
            cur.append(c)
            i += 1
            continue
        if top is not None:  # inside $( ) / ${ } / backticks
            if c == '(' and top == ')':
                stack.append(')')
            elif c == top:
                stack.pop()
            cur.append(c)
            i += 1
            continue
        if c.isspace() and c != '\n':
            end_word()
        elif c in ';|&\n()':
            end_cmd()
        else:
            cur.append(c)
        i += 1
    end_cmd()
    return cmds


def _name_part(word: str):
    """Text before the first `=` outside any nested span (whole word if none);
    the second item says whether an `=` was found."""
    stack = []
    skip = False
    for idx, c in enumerate(word):
        if skip:
            skip = False
            continue
        top = stack[-1] if stack else None
        nxt = word[idx + 1] if idx + 1 < len(word) else ''
        if c == '=' and not stack and idx > 0:
            return word[:idx], True
        if top == "'":
            if c == "'":
                stack.pop()
            continue
        if c == '$' and nxt in ('(', '{'):
            stack.append(')' if nxt == '(' else '}')
            skip = True
        elif c == '`':
            if top == '`':
                stack.pop()
            else:
                stack.append('`')
        elif c == '(' and top == ')':
            stack.append(')')
        elif top in (')', '}') and c == top:
            stack.pop()
    return word, False


def _builds_name(name: str) -> bool:
    return any(ch in name for ch in _NAME_BUILD_CHARS)


def _unquote_outer(word: str) -> str:
    if len(word) >= 2 and word[0] in ('"', "'") and word[-1] == word[0]:
        return word[1:-1]
    return word


def _word_base(word: str) -> str:
    return re.sub(r'(?i)\.exe$', '', _unquote_outer(word).replace('\\', '/').rsplit('/', 1)[-1]).lower()


def _dynamic_env_name(command: str, depth: int = 0):
    """First word whose env-var NAME is built at run time, else None."""
    for words in _shape_lex(command):
        k = 0
        while k < len(words):
            w = words[k]
            if _word_base(w) in _CMD_PREFIX_WORDS:
                k += 1
                continue
            name, has_eq = _name_part(w)
            if has_eq and _builds_name(name):
                return w  # leading NAME=value word
            if has_eq and re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', name):
                k += 1  # ordinary leading assignment: still command position
                continue
            break
        if k >= len(words):
            continue
        cmd = _word_base(words[k])
        rest = words[k + 1:]
        if cmd in _DECL_WORDS:
            for a in rest:
                if not a.startswith('-') and _builds_name(_name_part(a)[0]):
                    return a
        elif cmd == 'env':
            prev_unset = False
            for a in rest:
                name, has_eq = _name_part(a)
                if prev_unset and _builds_name(a):
                    return a
                prev_unset = a in ('-u', '--unset')
                if has_eq and _builds_name(name):
                    return a
        elif cmd in _SHELL_WORDS and depth < 3:
            for a in rest:
                if a[:1] in ('"', "'"):
                    r = _dynamic_env_name(_unquote_outer(a), depth + 1)
                    if r:
                        return r
    return None


def _member_cli_denial(command: str, payload_cwd: str):
    """Denial reason for a member Bash command, or None. Unparseable input
    raises (the caller fails closed for armed members)."""
    # READ expansions of the fence variables stay open (e.g. `$PA_HOME/...`
    # is a sanctioned spelling of her own store paths, proof 4i; the path
    # layer judges it) - any OTHER mention of one is a set/unset/override.
    # Quote/escape splitting (`PA_HO""ME=x`, `PA_HO\ME=x`) defeats a raw-text
    # match, so the fence also runs on a copy with those characters removed.
    squeezed = re.sub(r'''["'\\`^]''', '', command)
    for text in (command, squeezed):
        m = _FENCE_ENV_RE.search(_FENCE_ENV_READ_RE.sub(' ', text))
        if m:
            return 'a command naming the account variable ' + m.group(0)
    w = _ENV_WIPE_RE.search(command)
    if w:
        return 'a command that clears the account variables (' + w.group(0).strip() + ')'
    d = _dynamic_env_name(command)
    if d:
        return 'a command building an environment-variable name at run time (' + d[:60] + ')'
    return _analyze_commands(command, {'cwd': payload_cwd or None}, 0)


def _check_bash(payload: dict) -> int:
    tool_input = payload.get('tool_input') or {}
    command = tool_input.get('command')
    if not isinstance(command, str) or not command:
        return 0
    cmd_n = _norm(command)
    cli_why = _member_cli_denial(command, str(payload.get('cwd') or ''))
    if cli_why:
        _append_log(_pa_home(), 'Bash', command, str(payload.get('session_id') or ''))
        sys.stderr.write(CLI_DENY_TEMPLATE.format(what=cli_why[:MAX_LOGGED_PATH]) + '\n')
        return 2
    matched = set()
    for s, klass in _bash_denied_strings():
        if s in cmd_n:
            matched.add(klass)
    if _bash_names_top_level_db(cmd_n):
        matched.add('other')  # top-level *.sqlite*: no allow-out
    if _bash_names_bare_denied_dir(cmd_n):
        matched.add('other')  # no allow-out: a bare dir reaches the operator's files too
    if any(t in cmd_n for t in VAULT_NAME_TOKENS) or VAULT_SCRIPT_RE.search(cmd_n):
        matched.add('other')  # the credential vault: no allow-out
    if not matched:
        return 0
    tenant = _norm(_tenant_id()) if _tenant_id() else None
    ids = [_norm(t) for t in _task_ids()]
    has_member_token = bool(
        (tenant and _has_token(cmd_n, tenant))
        or any(t and _has_token(cmd_n, t) for t in ids))
    if 'other' in matched:
        pass  # no allow-out for the personal classes
    elif 'db' in matched and 'tenant_id' not in cmd_n:
        pass
    elif ('lane-brain' in matched or 'files' in matched) and not has_member_token:
        pass
    else:
        return 0
    session_id = str(payload.get('session_id') or '')
    _append_log(_pa_home(), 'Bash', command, session_id)
    sys.stderr.write(DENY_TEMPLATE.format(path=command[:MAX_LOGGED_PATH]) + '\n')
    return 2


FAIL_CLOSED_TEMPLATE = (
    "That couldn't be checked from this account, so tell the person plainly "
    "what you can't do here, offer what you can, and don't try another way."
)


def _fail_closed(why: str) -> int:
    """Armed member sessions refuse when the check itself cannot run;
    operator/unarmed sessions keep the family fail-open posture (exit 0)."""
    if not _is_member():
        return 0
    # The member-facing sentence names no reason; the log line keeps it. This
    # handler must never raise (a crash exits 1, which the harness treats as
    # non-blocking - the fence would open), so every step is guarded.
    try:
        _append_log(_pa_home(), 'fail-closed', why, '')
    except Exception:
        pass
    try:
        sys.stderr.write(FAIL_CLOSED_TEMPLATE.format(why=why) + '\n')
    except Exception:
        pass
    return 2


# ---- Operator arm (account-isolation WP-19) ----
#
# An UNARMED session (no PA_WORKER_TENANT_ROLE) is refused only when it
# reaches a family account's OWN spaces: the members' dirs, a member lane
# brain dir, a member lane store. Everything else — the operator's own
# files, shared spaces, unknown shapes, ancestor-rooted searches — exits 0.
# Failure posture is the family fail-open (H22: a bug here must never block
# the operator's own sessions); an internal error reaches main()'s
# _fail_closed, which returns 0 for an unarmed session.


def _check_operator_file(payload: dict) -> int:
    """FILE_TOOLS for an unarmed (operator) session: resolve the path with
    the SAME resolver and spellings the member file-tool path uses (~, MSYS,
    both separators). A path outside <PA_HOME> => 0. Read/Edit/Write/
    MultiEdit/NotebookEdit of a member-owned path => exit 2 with
    OPERATOR_REFUSAL. Grep/Glob are judged by their ROOT: at or inside a
    member-owned path => 2; an ANCESTOR root (<PA_HOME>, spaces,
    topic-brains, voice-inbox/lane-threads) => 0 — refusing those would
    break every operator search of the home folder (residual H14)."""
    tool_input = payload.get('tool_input') or {}
    tool = payload.get('tool_name')
    raw = None
    for key in ('file_path', 'path', 'notebook_path'):
        v = tool_input.get(key)
        if isinstance(v, str) and v:
            raw = v
            break
    if raw is None:
        # A path-less Grep/Glob searches the session cwd.
        if tool not in SEARCH_TOOLS:
            return 0
        raw = payload.get('cwd') or os.getcwd()
    resolved = _resolve_path(raw, payload.get('cwd') or os.getcwd())
    if resolved is None:
        return 0  # operator arm fails open (H22)
    rel = _rel_under(_root(_pa_home()), resolved)
    if rel is None:
        return 0  # outside <PA_HOME>: never member-owned
    if _is_member_owned(_norm(rel)):
        session_id = str(payload.get('session_id') or '')
        _append_log(_pa_home(), payload.get('tool_name') or 'Read', resolved,
                    session_id, role='operator')
        sys.stderr.write(OPERATOR_REFUSAL + '\n')
        return 2
    return 0


def _check_operator_bash(payload: dict) -> int:
    """Bash (or any command-carrying tool) for an unarmed session: the
    patterns are ANCHORED to the live home, exactly as the member layer's
    _bash_denied_strings anchors its strings — for each spelling b in
    _pa_home_spells(_pa_home()) (absolute + ~/.pa + home-variable spellings,
    never a new spelling table), deny when the normcased command contains
    b + separator + spaces/members (either separator, with or without a
    trailing one), or matches b + separator + (topic-brains or
    voice-inbox/lane-threads) + separator + <segment>.t-. A path in any
    other home (a test's temp PA_HOME), or the bare words in a source grep,
    never matches. Indirection is a declared residual. Otherwise 0."""
    tool_input = payload.get('tool_input') or {}
    command = tool_input.get('command')
    if not isinstance(command, str) or not command:
        return 0
    cmd_n = _norm(command)
    members_tail = r'[\\/]spaces[\\/]members[\\/]?'
    lane_tail = (r'[\\/](?:' + re.escape('topic-brains')
                 + r'|voice-inbox[\\/]lane-threads)[\\/][^\\/\s\'"]*\.t-')
    for b in _pa_home_spells(_pa_home()):
        b_e = re.escape(_norm(b))
        if re.search(b_e + members_tail, cmd_n) or re.search(b_e + lane_tail, cmd_n):
            session_id = str(payload.get('session_id') or '')
            _append_log(_pa_home(), payload.get('tool_name') or 'Bash', command,
                        session_id, role='operator')
            sys.stderr.write(OPERATOR_REFUSAL + '\n')
            return 2
    return 0


def _run_operator() -> int:
    """Unarmed (operator) sessions. Parse stdin; malformed or non-dict => 0.
    FILE_TOOLS => _check_operator_file; Bash, or ANY tool whose tool_input
    carries a string `command` (the PowerShell tool, Monitor — the member
    arm's own dispatch rule in _run) => _check_operator_bash; anything
    else => 0."""
    try:
        payload = json.loads(sys.stdin.read())
    except Exception:
        return 0
    if not isinstance(payload, dict):
        return 0
    tool = payload.get('tool_name')
    if tool in FILE_TOOLS:
        return _check_operator_file(payload)
    tool_input = payload.get('tool_input')
    if tool == 'Bash' or (isinstance(tool_input, dict) and isinstance(tool_input.get('command'), str)):
        return _check_operator_bash(payload)
    return 0


def _run() -> int:
    # Unarmed (operator) sessions: the operator arm (account-isolation
    # WP-19) refuses only the family account's own spaces; everything else
    # exits 0. The member path below is unchanged.
    if not _is_member():
        return _run_operator()
    try:
        payload = json.loads(sys.stdin.read())
    except Exception:
        return _fail_closed('malformed hook input')
    if not isinstance(payload, dict):
        return _fail_closed('malformed hook input')
    # Discriminator gate FIRST — every other session class pays one env read
    # and nothing else (operator byte-identity, spec §3.3).
    if not _is_member():
        return 0
    tool = payload.get('tool_name')
    if tool in FILE_TOOLS:
        return _check_file_tool(payload)
    # Every command-running tool, not only Bash (verifier 2026-11-23): the
    # PowerShell tool (CLAUDE_CODE_USE_POWERSHELL_TOOL), Monitor and any
    # later tool whose input carries a `command` string run a shell command
    # just the same and were passed through unchecked.
    tool_input = payload.get('tool_input')
    if tool == 'Bash' or (isinstance(tool_input, dict) and isinstance(tool_input.get('command'), str)):
        return _check_bash(payload)
    return 0


def main() -> int:
    try:
        return _run()
    except Exception:
        # Family posture is fail-open; an ARMED member session fails closed.
        return _fail_closed('internal error')


if __name__ == '__main__':
    sys.exit(main())
