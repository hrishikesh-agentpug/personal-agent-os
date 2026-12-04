"""Claude Code PreToolUse hook — guards working-tree git mutations
(`git checkout` / `git restore` / `git clean`) against OTHER sessions' live
work in this shared checkout.

Backlog P2, filed 2026-10-16 from the unattributed-reverter RCA: a peer
session's manual `git checkout`/`git restore` silently reverted another
session's fresh uncommitted edits — the reservation guard only watches
Edit/Write tools, so no infra saw working-tree git mutations at all.

Decision contract (fixed by the wave spec):
  * Not a mutating git command (or `git clean -n/--dry-run`) -> silent pass.
  * Pathless (whole-tree) form -> ALWAYS warn, never block.
  * Pathed form: resolve target paths; ONLY when a target is DIRTY in the
    shared tree AND a foreign live `pa claim` or a recent (<2h) awareness
    observation covers it:
      - claimed + dirty  -> BLOCK (exit 2, reason on stderr)
      - observed + dirty -> WARN  (additionalContext, exit 0)
  * Everything else passes silently (clean paths never warn).

Contract notes, mirroring reservation-guard.py where the shapes match:
  * Warn is delivered via `hookSpecificOutput.additionalContext` (plain
    stdout is invisible to the model on PreToolUse); block via exit code 2
    with the reason on stderr. Exit 2 is the documented PreToolUse block.
  * Repo containment is a pure string comparison against REPO_ROOT computed
    once from `__file__` (V9b) — a worktree checkout carries its own copy.
  * Python stdlib only. Fast by construction: the common case (a Bash
    command that is not a mutating git command) costs one regex scan and
    touches NO files. `git status` is spawned in EXACTLY one case — a pathed
    mutating command that already has a foreign claim or fresh observation
    overlap — because dirty-state is git's answer, not a file-read answer.
    Without that overlap the hook returns before any subprocess.
  * Failure posture: any internal exception is swallowed and the hook exits
    0 (fail-open, like reservation-guard's V4); a git status that cannot run
    under a claim overlap degrades the block to a WARN naming the claim —
    loud, never silent, never a false block.
  * Own rows never fire: a claim/observation whose bus address matches this
    session's own (SELF_ADDRESS_PROVIDER seam, defaulting to
    `_observations.self_address`) or whose dispatchId matches
    PA_WORKER_DISPATCH_ID is the caller's own work — reverting it is that
    session's own decision. Planned (`kind: 'planned'`) claim rows are
    declared intent, not locks, and never block (AI-255 semantics).
  * Dirty semantics per verb: checkout/restore can destroy TRACKED
    modifications (untracked files are safe from them); `git clean` can only
    destroy UNTRACKED files. dirty_for_verb() encodes both, so
    `git clean -fd` does not fire on a tracked edit and `git checkout -- f`
    does not fire on a merely-untracked f.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shlex
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

try:
    try:
        import _observations
    except ImportError:  # pragma: no cover — script run from an odd cwd
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import _observations
except Exception:  # pragma: no cover — awareness must never break the guard
    _observations = None

# pa/scripts/hooks/checkout-guard.py -> parents[3] = repo root (same layout
# as reservation-guard.py).
REPO_ROOT = Path(__file__).resolve().parents[3]

MAX_CONTEXT_CHARS = 1200
GIT_STATUS_TIMEOUT_S = 3

MUTATION_RE = re.compile(r'(?:^|[;&|(]\s*|\b(?:then|do|else)\s+)git\s+(checkout|restore|clean)(?=\s|$)')
_SEGMENT_CUT_RE = re.compile(r'&&|\|\||[;|\n]')

# Flags that consume the NEXT token as a value (per verb) — everything else
# starting with '-' is a plain flag. `--flag=value` inline forms are skipped
# by the leading-dash rule.
VALUE_FLAGS = {
    'checkout': {'-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'},
    'restore': {'-s', '--source', '--pathspec-from-file'},
    'clean': {'-e', '--exclude', '--pathspec-from-file'},
}

WHOLE_TREE_TEMPLATE = (
    '[pa checkout-guard] This command runs `git {verb}` with NO pathspec — it reverts or '
    'cleans the WHOLE working tree, and other sessions share this checkout. Run '
    '`git status --porcelain` and `pa claims` first; commit, claim, or restrict the '
    'command to explicit paths. Warning only — never blocks.'
)

BLOCK_TEMPLATE = (
    '[pa checkout-guard] BLOCKED: `git {verb}` targets {paths}, which git reports DIRTY '
    'while session "{session}" holds a live claim ({id}, note: "{note}"){bus}. Reverting '
    'now would destroy their uncommitted edits. Coordinate first: run `pa claims`, message '
    'the holding session{bus_hint}, and proceed only after you agree who yields.'
)

OBSERVED_TEMPLATE = (
    '[pa checkout-guard] `git {verb}` targets {paths}, dirty and edited {ago} min ago by '
    '"{owner}"{who} — they may still be working on it. Coordinate{hint} before reverting. '
    'Warning only — never blocks.'
)

UNVERIFIED_TEMPLATE = (
    '[pa checkout-guard] `git {verb}` targets {paths} covered by a live claim '
    '({id}, session "{session}"), but the dirty-state check could not run. Verify by hand '
    'with `git status --porcelain` before proceeding. Warning only — never blocks.'
)

# Test seams (mirror the _setXForTest convention used across pa). Both stay
# None in production; main() substitutes the real implementations.
STATUS_PROVIDER = None         # None -> one real `git status --porcelain=v1 -z` spawn
SELF_ADDRESS_PROVIDER = None   # None -> _observations.self_address(payload)


def _pa_home() -> Path:
    return Path(os.environ.get('PA_HOME') or (Path.home() / '.pa'))


def _iso_now() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


# ---------------------------------------------------------------------------
# Pure parsing
# ---------------------------------------------------------------------------

def parse_git_mutations(command: str) -> list:
    """Segments of `command` that run git checkout/restore/clean.

    One dict per invocation: {'verb', 'path_tokens', 'whole_tree', 'dry_run'}.
    `path_tokens` are RAW candidates (branch names and paths are
    indistinguishable before an existence check); `whole_tree` is True when
    no candidate token remains. A command-position lookahead (`git` must
    follow start, a shell separator, or then/do/else) keeps `echo git
    restore` and `git checkout-file` out.
    """
    segments = []
    for m in MUTATION_RE.finditer(command):
        verb = m.group(1)
        region = command[m.end():]
        cut = _SEGMENT_CUT_RE.search(region)
        if cut:
            region = region[:cut.start()]
        try:
            tokens = shlex.split(region, posix=True)
        except ValueError:
            tokens = [t for t in region.split() if t]

        path_tokens = []
        dry_run = False
        after_ddash = False
        i = 0
        while i < len(tokens):
            tok = tokens[i]
            i += 1
            if after_ddash:
                path_tokens.append(tok)
                continue
            if tok == '--':
                after_ddash = True
                continue
            if tok.startswith('-'):
                if verb == 'clean' and ('n' in tok or '--dry-run' in tok):
                    dry_run = True
                if tok in VALUE_FLAGS[verb] and '=' not in tok and i < len(tokens):
                    i += 1  # value flag consumes the next token
                continue
            path_tokens.append(tok)

        segments.append({
            'verb': verb,
            'path_tokens': path_tokens,
            'whole_tree': len(path_tokens) == 0,
            'dry_run': dry_run,
        })
    return segments


def parse_status_z(text):
    """`git status --porcelain=v1 -z` output -> [(xy, path), ...].

    Rename/copy entries carry the NEW path as the next NUL field; both are
    yielded so either end of a rename counts as dirty. Tolerant: empty and
    malformed fields are skipped, never raised."""
    entries = []
    if not text:
        return entries
    fields = text.split('\0')
    i = 0
    while i < len(fields):
        f = fields[i]
        i += 1
        if len(f) < 4:
            continue
        xy, path = f[:2], f[3:]
        entries.append((xy, path))
        if xy[0] in 'RC' and i < len(fields):
            entries.append((xy, fields[i]))
            i += 1
    return entries


def dirty_for_verb(verb: str, entries) -> set:
    """Paths the given verb can actually destroy, per its dirty semantics:
    checkout/restore destroy tracked modifications; clean destroys untracked
    files."""
    if verb == 'clean':
        return {p for xy, p in entries if xy == '??'}
    return {p for xy, p in entries if xy != '??'}


def _overlaps(a: str, b: str) -> bool:
    """Boundary-aware path overlap, mirroring reservations.ts's pathsOverlap:
    equal, or a '/'-boundary prefix in either direction."""
    return a == b or a.startswith(b + '/') or b.startswith(a + '/')


# ---------------------------------------------------------------------------
# Pure decision
# ---------------------------------------------------------------------------

def _resolve_rel(token: str, cwd: str):
    """Token -> repo-relative forward-slash path, or None when the token does
    not exist on disk (a branch name) or lies outside REPO_ROOT. Normcased
    membership with a separator boundary; rel sliced from the original-cased
    strings (same logic as reservation-guard.py / _observations.py)."""
    p = Path(token)
    if not p.is_absolute():
        p = Path(cwd or os.getcwd()) / token
    try:
        p = p.resolve()
        if not p.exists():
            return None
    except Exception:
        return None
    p_str = os.path.normcase(str(p))
    root_str = os.path.normcase(str(REPO_ROOT))
    if not (p_str == root_str or p_str.startswith(root_str + os.sep)):
        return None
    return (str(p)[len(str(REPO_ROOT)):].lstrip('/\\') or '.').replace('\\', '/')


def _is_own_claim(r: dict, self_bus: str, self_dispatch) -> bool:
    if self_bus and r.get('bus') == self_bus:
        return True
    return bool(self_dispatch) and r.get('dispatchId') == self_dispatch


def _live_foreign_claims(claims, now: datetime, self_bus: str, self_dispatch) -> list:
    out = []
    for r in claims:
        if not isinstance(r, dict):
            continue
        if r.get('kind') == 'planned':
            continue  # declared intent, not a lock (AI-255) — never blocks
        if _is_own_claim(r, self_bus, self_dispatch):
            continue
        expires_raw = r.get('expiresAt')
        if not isinstance(expires_raw, str):
            continue
        try:
            expires = datetime.fromisoformat(expires_raw.replace('Z', '+00:00'))
        except Exception:
            continue
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if expires > now:
            out.append(r)
    return out


def _is_own_observation(line: dict, self_bus: str, self_dispatch) -> bool:
    if self_bus and line.get('bus') == self_bus:
        return True
    return bool(self_dispatch) and line.get('dispatchId') == self_dispatch


def _first_claim_text(claims_over) -> dict:
    r = claims_over[0]
    bus = r.get('bus')
    return {
        'id': r.get('id'),
        'session': r.get('session'),
        'note': r.get('note'),
        'bus': f' (bus {bus})' if bus else '',
        'bus_hint': f' via `pa bus send {bus}`' if bus else '',
    }


def evaluate(command: str, *, cwd: str, status_entries, claims, observed_lines,
             self_bus: str = '', self_dispatch=None, now: datetime = None) -> dict:
    """The decision function. Pure apart from the on-disk existence check
    that separates path tokens from branch names.

    status_entries: parse_status_z output, or None when dirty state could
    not be determined. observed_lines: read_observations output (already
    window-filtered to <2h). Returns {'action': 'pass'|'warn'|'block',
    'text': str} — text is '' for pass."""
    if now is None:
        now = datetime.now(timezone.utc)

    segments = parse_git_mutations(command)
    if not segments:
        return {'action': 'pass', 'text': ''}
    if all(s['dry_run'] for s in segments):
        return {'action': 'pass', 'text': ''}

    live_claims = _live_foreign_claims(claims or [], now, self_bus, self_dispatch)

    for seg in segments:
        if seg['dry_run']:
            continue

        rels = []
        for tok in seg['path_tokens']:
            rel = _resolve_rel(tok, cwd)
            if rel and rel != '.':
                rels.append(rel)

        # No resolvable target: branch-only or whole-tree form. The spec
        # fixes this class: ALWAYS warn, never block.
        if seg['whole_tree'] or not rels:
            return {'action': 'warn',
                    'text': WHOLE_TREE_TEMPLATE.format(verb=seg['verb'])}

        rel_list = ', '.join(f'`{r}`' for r in rels)

        claims_over = []
        for r in live_claims:
            for rp in r.get('paths') or []:
                if isinstance(rp, str) and not rp.startswith('@') and any(_overlaps(rp, rel) for rel in rels):
                    claims_over.append(r)
                    break

        obs_over = []
        for line in observed_lines or []:
            if not isinstance(line, dict) or _is_own_observation(line, self_bus, self_dispatch):
                continue
            for op in line.get('paths') or []:
                if isinstance(op, str) and not op.startswith('@') and any(_overlaps(op, rel) for rel in rels):
                    obs_over.append(line)
                    break

        if not claims_over and not obs_over:
            continue

        if status_entries is None:
            dirty = None
        else:
            dirty = dirty_for_verb(seg['verb'], status_entries)

        dirty_hit = dirty is not None and any(
            _overlaps(d, rel) for d in dirty for rel in rels)

        if claims_over:
            if dirty is None:
                c = _first_claim_text(claims_over)
                return {'action': 'warn',
                        'text': UNVERIFIED_TEMPLATE.format(
                            verb=seg['verb'], paths=rel_list,
                            id=c['id'], session=c['session'])}
            if dirty_hit:
                c = _first_claim_text(claims_over)
                return {'action': 'block',
                        'text': BLOCK_TEMPLATE.format(
                            verb=seg['verb'], paths=rel_list, **c)}
            continue  # claimed but clean — clean paths never warn

        if obs_over and (dirty is None or dirty_hit):
            line = obs_over[0]
            ts = line.get('ts')
            try:
                ts_epoch = datetime.fromisoformat(str(ts).replace('Z', '+00:00')).timestamp()
                ago = max(0, int((now.timestamp() - ts_epoch) // 60))
            except Exception:
                ago = '?'
            owner = line.get('session')
            bus = line.get('bus')
            who = f' (bus {bus})' if bus and bus != owner else ''
            hint = f' via `pa bus send {bus}`' if bus else ' (check `pa claims`)'
            return {'action': 'warn',
                    'text': OBSERVED_TEMPLATE.format(
                        verb=seg['verb'], paths=rel_list, ago=ago,
                        owner=owner, who=who, hint=hint)}

    return {'action': 'pass', 'text': ''}


# ---------------------------------------------------------------------------
# IO providers + hook entry
# ---------------------------------------------------------------------------

def _git_status_entries():
    """One real `git status --porcelain=v1 -z` in REPO_ROOT. Returns None on
    ANY failure — the caller degrades a claim overlap to a warn, never a
    false block."""
    try:
        proc = subprocess.run(
            ['git', 'status', '--porcelain=v1', '-z'],
            cwd=str(REPO_ROOT), capture_output=True, text=True,
            timeout=GIT_STATUS_TIMEOUT_S)
        if proc.returncode != 0:
            return None
        return parse_status_z(proc.stdout)
    except Exception:
        return None


def _self_address(payload) -> str:
    if SELF_ADDRESS_PROVIDER is not None:
        try:
            return SELF_ADDRESS_PROVIDER(payload) or ''
        except Exception:
            return ''
    if _observations is None:
        return ''
    try:
        return _observations.self_address(payload) or ''
    except Exception:
        return ''


def _append_log(pa_home: Path, decision: dict, seg, rel_list: str, session_id: str,
                claims_over) -> None:
    try:
        entry = {
            'timestamp': _iso_now(),
            'level': 'warn',
            'module': 'checkout-guard',
            'message': 'checkout block' if decision['action'] == 'block' else 'checkout warn',
            'refId': 's-' + secrets.token_hex(6),
            'verb': seg['verb'],
            'path': rel_list,
            'toolName': 'Bash',
            'hookSessionId': session_id,
        }
        if claims_over:
            entry['reservationId'] = claims_over[0].get('id')
            entry['holder'] = claims_over[0].get('session')
        pa_home.mkdir(parents=True, exist_ok=True)
        with open(pa_home / 'app.log.jsonl', 'a', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(entry) + '\n')
    except Exception:
        pass


def _emit_warn(text: str) -> None:
    print(json.dumps({
        'hookSpecificOutput': {
            'hookEventName': 'PreToolUse',
            'additionalContext': text[:MAX_CONTEXT_CHARS],
        }
    }))


def _run() -> int:
    payload = json.loads(sys.stdin.read())
    if not isinstance(payload, dict):
        return 0
    if payload.get('tool_name') != 'Bash':
        return 0
    tool_input = payload.get('tool_input') or {}
    command = tool_input.get('command')
    if not isinstance(command, str) or not command:
        return 0

    segments = parse_git_mutations(command)
    if not segments or all(s['dry_run'] for s in segments):
        return 0

    now = datetime.now(timezone.utc)
    pa_home = _pa_home()
    session_id = str(payload.get('session_id') or '')
    cwd = payload.get('cwd') or os.getcwd()
    self_bus = _self_address(payload)
    self_dispatch = os.environ.get('PA_WORKER_DISPATCH_ID')

    # Whole-tree and branch-only segments decide WITHOUT any store read or
    # subprocess — the spec fixes this class as an unconditional warn (a
    # pathless checkout/restore/clean reverts or cleans the WHOLE tree; a
    # `git checkout <branch>` whose name matches no file is the same form).
    def _segment_rels(seg):
        return [rel for rel in (_resolve_rel(tok, cwd) for tok in seg['path_tokens'])
                if rel and rel != '.']

    for seg in segments:
        if seg['dry_run']:
            continue
        if seg['whole_tree'] or not _segment_rels(seg):
            decision = {'action': 'warn',
                        'text': WHOLE_TREE_TEMPLATE.format(verb=seg['verb'])}
            _emit_warn(decision['text'])
            _append_log(pa_home, decision, seg, '(whole tree)', session_id, [])
            return 0

    # Signal-gated: read the two stores only now that a pathed mutating
    # command is actually running.
    try:
        with open(pa_home / 'reservations.json', encoding='utf-8') as f:
            store = json.load(f)
        claims = store.get('reservations') if isinstance(store, dict) else None
        if not isinstance(claims, list):
            claims = []
    except Exception:
        claims = []

    observed = []
    if _observations is not None:
        try:
            observed = _observations.read_observations(pa_home, now_epoch=now.timestamp())
        except Exception:
            observed = []

    live_claims = _live_foreign_claims(claims, now, self_bus, self_dispatch)
    if not live_claims and not observed:
        return 0  # no signal at all — pass silently, no git spawn

    # Pre-check overlap on the resolved targets before paying for git.
    resolved = []
    for seg in segments:
        if seg['dry_run']:
            continue
        resolved.extend(_segment_rels(seg))
    resolved = list(dict.fromkeys(resolved))

    def _signal_covers():
        for r in live_claims:
            for rp in r.get('paths') or []:
                if isinstance(rp, str) and not rp.startswith('@'):
                    if any(_overlaps(rp, rel) for rel in resolved):
                        return True
        for line in observed:
            if not isinstance(line, dict) or _is_own_observation(line, self_bus, self_dispatch):
                continue
            for op in line.get('paths') or []:
                if isinstance(op, str) and not op.startswith('@'):
                    if any(_overlaps(op, rel) for rel in resolved):
                        return True
        return False

    if not _signal_covers():
        return 0  # no overlap — clean-path pass, still no git spawn

    status_entries = STATUS_PROVIDER() if STATUS_PROVIDER is not None else _git_status_entries()

    decision = evaluate(command, cwd=cwd, status_entries=status_entries,
                        claims=claims, observed_lines=observed,
                        self_bus=self_bus, self_dispatch=self_dispatch, now=now)

    if decision['action'] == 'pass':
        return 0

    if decision['action'] == 'block':
        seg = next(s for s in segments if not s['dry_run'])
        claims_over = [r for r in live_claims
                       if any(isinstance(rp, str) and not rp.startswith('@')
                              and any(_overlaps(rp, rel) for rel in resolved)
                              for rp in r.get('paths') or [])]
        _append_log(pa_home, decision, seg, ', '.join(resolved), session_id, claims_over)
        sys.stderr.write(decision['text'][:MAX_CONTEXT_CHARS] + '\n')
        return 2

    seg = next(s for s in segments if not s['dry_run'])
    _emit_warn(decision['text'])
    _append_log(pa_home, decision, seg, ', '.join(resolved), session_id, [])
    return 0


def main() -> int:
    try:
        return _run()
    except Exception:
        return 0  # never break the session on our own failure (V4)


if __name__ == '__main__':
    sys.exit(main())
