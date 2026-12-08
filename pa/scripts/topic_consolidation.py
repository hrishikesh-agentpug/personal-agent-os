#!/usr/bin/env python3
"""
Nightly topic consolidation — small overlapping topics merge into their larger home.

Deterministic companion to topic_brains.py, invoked by the memory-consolidation
skill as Step 4C (operator feature, 2026-09-14). No LLM involvement.

What it does each run:
- Censuses the day's topic activity from conversation-history.jsonl (turns per
  thread in the last WINDOW_HOURS; all roles — counting assistant turns is the
  conservative direction: more activity = fewer merges).
- Finds merge candidates: registry topics with < MIN_TURNS turns whose title
  tokens overlap a larger topic's title by >= OVERLAP_THRESHOLD (containment of
  the smaller name's token set in the larger name's).
- Merges: appends the source brain's content to the target brain under an
  'Absorbed from' header, stamps the target brain with its watermark stamp
  (consolidated/covers, fix 3a 2026-09-25 — an unstamped target respools its
  full archive nightly), stamps the source brain folded-into=<target> (the
  INDEX then renders 'merged -> <target>'), and removes the source topic from
  the names registry. Historical records never move — the archive is
  append-only and the voice-inbox ledger's routed_to history stays; only
  FUTURE routing changes, because route_task.py's resolve_topic and every
  other registry consumer no longer see the merged topic.
- Never merges: thread 0 (general catch-all), the top TOP_ACTIVITY_GUARD topics
  by census (among topics with actual turns — zero-turn topics never occupy
  guard slots), topics with active records (running/queued orchestrator threads,
  open or in-flight topic tasks), EXEMPT.json rows (the operator's hand flag —
  the "operator-created/renamed" guard implemented via the registry that
  exists), thread-id-collision topics, and anything without an eligible target.

Write order is fail-closed: brain writes first, registry removal LAST — a
failure partway leaves the topic registered and merely unstamped, never a
deregistered topic with orphaned brain content.

Output: human lines plus one machine-readable line
`TOPIC_CONSOLIDATION_RESULT: {json}` for the skill's report steps.

`merge` subcommand (2026-09-23 WP-D): operator-chosen --from/--into pairs run
the SAME merge_topic internals (identical postconditions; fail-closed order),
dry-run by default (--yes applies), per-pair fail-soft with a
`TOPIC_MERGE_RESULT: merged=<n> failed=<m> skipped=<k>` summary. The nightly
census path is the BARE invocation (no subcommand) and is unchanged.
--create-target/--target-name mint a pwa lane through `pa conversation mint`
(mint_pwa_lane) or rename a `0_` target in the registry; a telegram-keyed
target is frozen and skipped. validate_topic_name here is a deliberate local twin of
route_task.py's rule — pa/scripts must not import across into
projects/voice-inbox/scripts.

Fixed-taxonomy pass (2026-09-26, phase 4): after the fragment merges the
nightly run adds ONE deterministic decision pass — fold/add/split/merge/
rename/retire/hide over the universal seed — from ledger traffic, bucket
operator turns, area_proposed events and brain sizes, under ordered guards
(decision cap, 14-day cooldown, 30-day immunity, and a 90-day reversal guard
keyed on the audit lineage pair or token overlap — never names). Decisions
append `kind: taxonomy` rows to ~/.pa/consolidation-audit.jsonl and surface
in the result JSON's `taxonomy` block. `taxonomy` runs the pass alone for
drills (--dry-run default, --yes applies; --undo <refId> inverts one
decision). `migrate` applies the deployment's manifest night by night
(<= 5 merges per night, `kind: migration` audit rows, 7-day undo); folds
never move archive rows. Contract: docs/topics-taxonomy.md.
"""

import argparse
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta

from typing import Callable, Dict, Iterator, List, Optional, Set, Tuple

from dir_lock_refusal import _refused_lock_age_ms

# The CONFIGURED local timezone: PA_TZ_OFFSET_MINUTES minutes east of UTC,
# default (and invalid-input fallback) 0 = UTC — same convention as
# topic_brains.py and the TS ist.ts helpers (never a bare timedelta shift on
# a UTC datetime).
def _configured_tz() -> timezone:
    raw = os.environ.get("PA_TZ_OFFSET_MINUTES")
    if raw is None or raw == "":
        return timezone.utc
    try:
        return timezone(timedelta(minutes=int(raw)))
    except ValueError:
        return timezone.utc


LOCAL_TZ = _configured_tz()

# naive datetime.min is illegal as a sort fallback next to _row_ts()'s aware
# values (2026-10-19 fragment: "can't compare offset-naive and offset-aware
# datetimes" whenever >=2 eligible candidates mixed decided/undecided keys)
AWARE_MIN = datetime.min.replace(tzinfo=timezone.utc)

# Frozen merge rules (operator feature, 2026-09-14).
MIN_TURNS = 3                 # K: census turns in the window below which a topic is a merge candidate
OVERLAP_THRESHOLD = 0.5       # title token containment of the smaller name required to merge
WINDOW_HOURS = 24             # census window
TOP_ACTIVITY_GUARD = 3        # the N most active topics are never merge sources

# Generic vocabulary that carries no domain meaning when two topic titles are
# compared. Without it, 'claude-support' vs 'zclaude-support' would clear the
# threshold on the shared 'support' and merge two deliberately separate
# per-worker topics.
STOPWORDS = frozenset({
    'support', 'general', 'discussion', 'discussions', 'queries', 'query',
    'misc', 'miscellaneous', 'other', 'stuff', 'things', 'talk', 'chat',
    'topics', 'topic', 'notes', 'updates', 'update', 'info', 'the', 'and',
    'for', 'about',
})

STAMP_PATTERN = re.compile(
    r'<!-- topic-brain: consolidated=([^\s]+) covers=([^\s]+)(?: folded-into=([^\s]+))? ?-->'
)
ANY_STAMP_PATTERN = re.compile(r'<!-- topic-brain: .*? ?-->\n?')
TOPIC_KEY_PATTERN = re.compile(r'^(-?\d+)_(\d+)$')

# Thread-record statuses that mean work is still live on a topic.
LIVE_THREAD_STATUSES = frozenset({'running', 'queued'})

# Explicit `merge` subcommand (WP-D, 2026-09-23). TOPIC_NAME_MAX and
# validate_topic_name are a deliberate local twin of route_task.py's rules —
# pa/scripts must not import across into projects/voice-inbox/scripts.
TOPIC_NAME_MAX = 40
# pa's CLI: the ONE pwa-lane mint spine (mint_pwa_lane below shells out to it).
PA_CLI_JS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'dist', 'bin', 'pa.js')
MINT_LINE_RE = re.compile(r'^(minted|reused) (0_\d+) channel=pwa\b', re.M)


def validate_topic_name(name: str) -> bool:
    """Twin of route_task.validate_topic_name: 1-5 words, <=TOPIC_NAME_MAX
    chars, no sentence punctuation, every word starting with an uppercase
    letter or a digit."""
    value = (name or '').strip()
    if not value or len(value) > TOPIC_NAME_MAX:
        return False
    if any(ch in value for ch in '.!?;:,'):
        return False
    words = value.split()
    if len(words) > 5:
        return False
    return all(w == '&' or w[0].isupper() or w[0].isdigit() for w in words)


def mint_pwa_lane(name: str, description: str, pa_home: str) -> Tuple[str, str]:
    """Mint (or reuse) a pwa lane through pa's ONE mint spine (`pa conversation mint`) - never
    a hand-allocated 0_<seq>, never a Bot API call. Returns (status, key), status
    'minted'|'reused'. Raises RuntimeError on any failure. MUST run OUTSIDE
    topic_registry_lock: the TS spine takes the same lock."""
    node = shutil.which('node')
    if not node or not os.path.exists(PA_CLI_JS):
        raise RuntimeError('pa CLI not found')
    argv = [node, PA_CLI_JS, 'conversation', 'mint', '--name', name]
    if description:
        argv += ['--description', description]
    try:
        proc = subprocess.run(
            argv, capture_output=True, text=True, encoding='utf-8', errors='replace',
            timeout=60, env=dict(os.environ, PA_HOME=pa_home),
            creationflags=(subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0))
    except (subprocess.SubprocessError, OSError) as exc:
        # Contract: RuntimeError on ANY failure (cmd_merge's inner handler
        # catches only RuntimeError; a bare TimeoutExpired would crash the run).
        raise RuntimeError(f'pa conversation mint could not run: {exc}') from exc
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or '').strip()
        raise RuntimeError(f'pa conversation mint exit {proc.returncode}: {tail[:200]}')
    match = MINT_LINE_RE.search(proc.stdout or '')
    if not match:
        raise RuntimeError('pa conversation mint printed no lane key')
    return match.group(1), match.group(2)


def folded_into_of(paths: Dict[str, str], topic_key: str) -> Optional[str]:
    """The folded-into target stamped on the topic's brain, if any."""
    content = read_brain(paths, topic_key)
    if content is None:
        return None
    match = STAMP_PATTERN.search(content)
    return match.group(3) if match else None


def _registry_entry(registry: Dict[str, Dict[str, dict]], topic_key: str
                    ) -> Optional[dict]:
    """The registry entry for a topic key, None when absent/not a mapping."""
    chat_key, _, thread_key = topic_key.rpartition('_')
    chat = registry.get(chat_key)
    entry = chat.get(thread_key) if isinstance(chat, dict) else None
    return entry if isinstance(entry, dict) else None


def _existing_thread_for_name(registry: Dict[str, Dict[str, dict]], chat_key: str,
                              name: str) -> Optional[int]:
    """The chat's existing topic whose name matches (case-insensitive) — twin
    of route_task.existing_thread_for_name / rename_topics' collision guard.
    WP-10 (SPEC §3.9.7-6, defense in depth): member rows never answer — a
    member lane must never block (or be named as the owner of) an operator
    rename; C17's ` (t-<id>)` name suffix already makes the collision
    impossible, this makes it impossible twice."""
    chat = registry.get(chat_key)
    if not isinstance(chat, dict):
        return None
    for thread_str, entry in chat.items():
        if is_member_row(entry):
            continue
        entry_name = entry if isinstance(entry, str) else (
            entry.get('name') if isinstance(entry, dict) else None)
        if isinstance(entry_name, str) and entry_name.strip().lower() == name.strip().lower():
            try:
                return int(thread_str)
            except ValueError:
                continue
    return None


def resolve_pa_home() -> str:
    """PA_HOME from env or ~/.pa (same precedence as topic_brains.py)."""
    return os.environ.get('PA_HOME') or os.path.join(os.path.expanduser('~'), '.pa')


def resolve_paths(pa_home: str) -> Dict[str, str]:
    """Resolve all file paths for topic consolidation."""
    return {
        'pa_home': pa_home,
        'conversation_history': os.path.join(pa_home, 'conversation-history.jsonl'),
        'topic_names': os.path.join(pa_home, 'telegram-topic-names.json'),
        'topic_brains_dir': os.path.join(pa_home, 'topic-brains'),
        'exempt_registry': os.path.join(pa_home, 'topic-brains', 'EXEMPT.json'),
        'consolidation_audit': os.path.join(pa_home, 'consolidation-audit.jsonl'),
        'topic_threads_dir': os.path.join(pa_home, 'topic-threads'),
        'pwa_lane_threads_dir': os.path.join(pa_home, 'voice-inbox', 'lane-threads'),
        'topic_tasks_dir': os.path.join(pa_home, 'topic-tasks'),
    }


def load_registry(path: str) -> Dict[str, Dict[str, dict]]:
    """Load the topic-names registry. MISSING OR UNREADABLE ABORTS the run —
    a merge script that cannot see the full registry must never merge (an
    unseen topic could be the right home for a candidate)."""
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError('topic-names registry is not an object')
    for chat_str, threads in data.items():
        if not isinstance(threads, dict):
            raise ValueError(f'registry chat {chat_str} is not an object')
    return data


def is_member_row(entry: object) -> bool:
    """A registry entry is MEMBER-owned iff it is a dict carrying `tenant`
    (account-isolation W2, WP-10 — SPEC §3.9.7-1; the WP-7 §3.9.2 rows are
    chat-'0' kind:'ops' hidden:true named `<Template> (t-<id>)`). NEVER keyed
    on kind or hidden (C16): hidden is not ownership — the fold pass un-hides
    on a match and the rename pass includes hidden rows, so only the tenant
    field is ownership."""
    return isinstance(entry, dict) and 'tenant' in entry


def operator_view(registry: Dict[str, Dict[str, dict]]
                  ) -> Dict[str, Dict[str, dict]]:
    """The operator-side snapshot (SPEC §3.9.7-2): a deep copy with every
    member row removed (chat dicts kept even when emptied). Every non-writer
    snapshot load wraps load_registry in this — the passes then cannot see a
    member row at any decision point. Member rows stay on disk untouched;
    writers reach them only through update_registry_locked, whose funnel
    invariant refuses any mutate that changes one."""
    view = copy.deepcopy(registry)
    for chat in view.values():
        if not isinstance(chat, dict):
            continue
        for thread in [t for t, e in chat.items() if is_member_row(e)]:
            del chat[thread]
    return view


def save_registry(path: str, data: Dict[str, Dict[str, dict]]) -> None:
    """Persist the registry atomically (tmp + rename, same shape the bot's
    saveTopicNames writes: indent=2). Unknown entry fields pass through
    untouched — only the merged topic's key is deleted. RAW persist only —
    callers reach it through update_registry_locked so every write holds
    topic_registry_lock."""
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
    os.replace(tmp, path)


# --- Topic-registry mutex (2026-09-25 channel wave W1) ------------------------
# Replica of route_task.topic_registry_lock — the same mkdir-lock mechanics
# (stale window, retry budget, fail-loud, rmdir release) so every registry
# writer serializes on ONE proper-lockfile-compatible dir lock. The terminal
# error adapts to this file's style (raise, caught by the callers' fail-soft
# handlers / the merge loop's FAILED path) instead of route_task's
# process-exiting fail(). NOT reentrant.

TOPIC_REGISTRY_LOCK_STALE_MS = 5_000
TOPIC_REGISTRY_LOCK_RETRIES = 5
TOPIC_REGISTRY_LOCK_MIN_SLEEP_S = 0.05
TOPIC_REGISTRY_LOCK_MAX_SLEEP_S = 0.5


@contextmanager
def topic_registry_lock(path: str) -> Iterator[None]:
    """Acquire the shared topic-registry mutex on `path`'s `.lock` dir;
    release on exit (never throws on release). Verbatim port of
    route_task.topic_registry_lock — see its docstring for the stale-steal
    and fail-loud contract."""
    lock_dir = path + '.lock'
    sleep_s = TOPIC_REGISTRY_LOCK_MIN_SLEEP_S
    attempts = 0
    while True:
        try:
            os.mkdir(lock_dir)
            break  # acquired
        except (FileExistsError, PermissionError) as refusal:
            age_ms = _refused_lock_age_ms(lock_dir, refusal)
            held = age_ms is not None  # None: released between mkdir and stat — retry now
            if held and age_ms > TOPIC_REGISTRY_LOCK_STALE_MS:
                shutil.rmtree(lock_dir, ignore_errors=True)  # dead holder: steal
                held = False
            if held:
                if attempts >= TOPIC_REGISTRY_LOCK_RETRIES:
                    raise RuntimeError(
                        'topic registry is locked by another writer (live lock held past '
                        f'{TOPIC_REGISTRY_LOCK_RETRIES} retries); not writing unguarded — '
                        'rerun this command once the other writer finishes')
                time.sleep(sleep_s)
                sleep_s = min(sleep_s * 2, TOPIC_REGISTRY_LOCK_MAX_SLEEP_S)
            # Vanish/steal paths retry immediately, but every path counts: a
            # hard ceiling stops a pathological acquire/vanish cycle from
            # spinning forever — falling through UNLOCKED (the alternative)
            # is the exact silent loss this mutex exists to prevent.
            attempts += 1
            if attempts > TOPIC_REGISTRY_LOCK_RETRIES * 3:
                raise RuntimeError(
                    'topic registry lock kept racing (vanished/stale repeatedly); '
                    'not writing unguarded — rerun this command')
    try:
        yield
    finally:
        try:
            os.rmdir(lock_dir)
        except OSError:
            pass  # stolen by a stale-check or already gone


def _member_row_fingerprint(registry: Dict[str, Dict[str, dict]]
                            ) -> Dict[Tuple[str, str], str]:
    """The member rows of a registry as {(chat, thread): canonical json} —
    the write funnel's before/after invariant key (SPEC §3.9.7-4)."""
    return {(chat, thread): json.dumps(entry, sort_keys=True)
            for chat, threads in registry.items()
            if isinstance(threads, dict)
            for thread, entry in threads.items() if is_member_row(entry)}


def update_registry_locked(path: str,
                           mutate: Callable[[Dict[str, Dict[str, dict]]], None]
                           ) -> Dict[str, Dict[str, dict]]:
    """ONE registry write section (2026-09-25 channel wave W1): lock → fresh
    load_registry → mutate → save_registry. The fresh load inside the lock is
    what keeps a concurrent writer's entry from being clobbered by this save
    (the old stale-whole-file-snapshot race: one writer's save resurrected
    rows another writer had already removed). Returns the registry as written.
    WP-10 (SPEC §3.9.7-4): the member rows are fingerprinted before and after
    the mutate; ANY difference raises BEFORE save_registry — consolidation
    must not change a member-owned registry row (nothing is written)."""
    with topic_registry_lock(path):
        fresh = load_registry(path)
        member_before = _member_row_fingerprint(fresh)
        mutate(fresh)
        if _member_row_fingerprint(fresh) != member_before:
            raise RuntimeError(
                'consolidation must not change a member-owned registry row')
        save_registry(path, fresh)
    return fresh


def load_exempt_registry(path: str) -> Dict[str, str]:
    """EXEMPT.json rows are the operator's hand flags; any class means
    never-a-source. Missing file → no flags (same fail-open as topic_brains)."""
    if not os.path.exists(path):
        return {}
    try:
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return {k: v for k, v in data.items() if isinstance(v, str)} if isinstance(data, dict) else {}
    except (json.JSONDecodeError, IOError):
        return {}


def census_turns(archive_path: str, now_utc: datetime,
                 window_hours: float = WINDOW_HOURS) -> Dict[int, int]:
    """Count conversation-archive turns per thread within the window.

    Same hygiene as topic_brains.py's spooler: thread_id must be a real int > 0
    (bool excluded), timestamp present and parseable and not the epoch
    sentinel. All roles count — the census is anti-merge protection, so the
    conservative direction is MORE counted activity.
    """
    counts: Dict[int, int] = {}
    if not os.path.exists(archive_path):
        return counts
    cutoff = now_utc - timedelta(hours=window_hours)
    with open(archive_path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                turn = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(turn, dict):
                continue
            thread_id = turn.get('thread_id')
            if not isinstance(thread_id, int) or isinstance(thread_id, bool) or thread_id <= 0:
                continue
            ts_raw = turn.get('timestamp')
            if not ts_raw or not isinstance(ts_raw, str) or ts_raw.startswith('1970-01-01'):
                continue
            try:
                ts = datetime.fromisoformat(ts_raw.replace('Z', '+00:00'))
            except ValueError:
                continue
            if ts < cutoff or ts > now_utc:
                continue
            counts[thread_id] = counts.get(thread_id, 0) + 1
    return counts


def archive_max_ts(paths: Dict[str, str], chat_key: str, thread_id: int
                   ) -> Optional[str]:
    """Max raw timestamp over a topic's FULL archive history — census_turns'
    hygiene rules (real int > 0 thread, str timestamp, not epoch sentinel,
    parseable), no window cutoff. Archive turns carry thread_id only, so
    chat_key cannot be matched on disk truth (same as topic_brains.py's stamp
    mode); it is kept in the signature for callers. None when no eligible
    turn."""
    del chat_key  # archive turns carry thread_id only — see docstring
    archive_path = paths['conversation_history']
    if not os.path.exists(archive_path):
        return None
    best_dt: Optional[datetime] = None
    best_raw: Optional[str] = None
    with open(archive_path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                turn = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(turn, dict):
                continue
            turn_thread = turn.get('thread_id')
            if turn_thread != thread_id:
                continue
            if (not isinstance(turn_thread, int) or isinstance(turn_thread, bool)
                    or turn_thread <= 0):
                continue
            ts_raw = turn.get('timestamp')
            if not ts_raw or not isinstance(ts_raw, str) or ts_raw.startswith('1970-01-01'):
                continue
            try:
                ts = datetime.fromisoformat(ts_raw.replace('Z', '+00:00'))
            except ValueError:
                continue
            if ts.tzinfo is None:
                continue
            if best_dt is None or ts > best_dt:
                best_dt = ts
                best_raw = ts_raw
    return best_raw


def tokenize(name: str) -> Set[str]:
    """Lowercase alphanumeric tokens, stopwords and sub-3-char fragments
    dropped. Digits stay — '2' in a proliferated '-2' topic is signal."""
    raw = re.split(r'[^0-9a-z]+', name.lower())
    return {t for t in raw if len(t) >= 3 and t not in STOPWORDS} | {
        t for t in raw if t.isdigit()
    }


def title_overlap(name_a: str, name_b: str) -> float:
    """Containment of the SMALLER name's token set in the larger: how much of
    the candidate's identity the target's title already covers."""
    tokens_a = tokenize(name_a)
    tokens_b = tokenize(name_b)
    if not tokens_a or not tokens_b:
        return 0.0
    smaller = tokens_a if len(tokens_a) <= len(tokens_b) else tokens_b
    larger = tokens_b if smaller is tokens_a else tokens_a
    return len(smaller & larger) / len(smaller)


def active_records_split(topic_key: str, paths: Dict[str, str]) -> Dict[str, int]:
    """Split guard returning counts of live records by category.

    Returns {'live_threads': int, 'running_tasks': int, 'open_tasks': int}.
    - live_threads: records with status in LIVE_THREAD_STATUSES in the topic's
      thread store (0_<n> keys read pwa_lane_threads_dir, others read
      topic_threads_dir).
    - running_tasks: record count in <topic_tasks_dir>/<key>.running.json.
    - open_tasks: record count in <topic_tasks_dir>/<key>.json (the open queue).
    Unreadable files are treated as empty for counting purposes (fail-closed is
    handled by the caller via has_active_records).
    """
    result = {'live_threads': 0, 'running_tasks': 0, 'open_tasks': 0}

    # Thread store (same dir-selection rule as has_active_records)
    threads_dir = (paths['pwa_lane_threads_dir']
                   if re.fullmatch(r'0_\d+', topic_key) and 'pwa_lane_threads_dir' in paths
                   else paths['topic_threads_dir'])
    threads_path = os.path.join(threads_dir, f'{topic_key}.json')
    if os.path.exists(threads_path):
        try:
            with open(threads_path, 'r', encoding='utf-8') as f:
                records = json.load(f)
            if isinstance(records, dict):
                for rec in records.values():
                    if isinstance(rec, dict) and rec.get('status') in LIVE_THREAD_STATUSES:
                        result['live_threads'] += 1
        except (json.JSONDecodeError, IOError, OSError):
            pass  # fail-closed handled by has_active_records

    # Running tasks
    running_path = os.path.join(paths['topic_tasks_dir'], f'{topic_key}.running.json')
    if os.path.exists(running_path):
        try:
            with open(running_path, 'r', encoding='utf-8') as f:
                tasks = json.load(f)
            if isinstance(tasks, list):
                result['running_tasks'] = len(tasks)
        except (json.JSONDecodeError, IOError, OSError):
            pass

    # Open tasks
    open_path = os.path.join(paths['topic_tasks_dir'], f'{topic_key}.json')
    if os.path.exists(open_path):
        try:
            with open(open_path, 'r', encoding='utf-8') as f:
                tasks = json.load(f)
            if isinstance(tasks, list):
                result['open_tasks'] = len(tasks)
        except (json.JSONDecodeError, IOError, OSError):
            pass

    return result


def has_active_records(topic_key: str, paths: Dict[str, str]) -> Optional[str]:
    """Reason string when the topic has live records, None when it is quiet.

    Two thread stores checked:
    - topic-threads/<key>.json, and since unified routing brain phase D
      voice-inbox/lane-threads/<key>.json for a pwa lane key (`0_<n>`):
      any orchestrator thread running or queued.
    - topic-tasks/<key>.json / <key>.running.json: any open or in-flight task
      record. (.notes.json operator notes are durable by design — not live
      records, and the merge never touches them.)
    """
    split = active_records_split(topic_key, paths)

    # Live threads take precedence in the reason string
    if split['live_threads'] > 0:
        # We need to get the specific thread info for the reason string
        threads_dir = (paths['pwa_lane_threads_dir']
                       if re.fullmatch(r'0_\d+', topic_key) and 'pwa_lane_threads_dir' in paths
                       else paths['topic_threads_dir'])
        threads_path = os.path.join(threads_dir, f'{topic_key}.json')
        if os.path.exists(threads_path):
            try:
                with open(threads_path, 'r', encoding='utf-8') as f:
                    records = json.load(f)
                if isinstance(records, dict):
                    for rec in records.values():
                        if isinstance(rec, dict) and rec.get('status') in LIVE_THREAD_STATUSES:
                            return f'live orchestrator thread {rec.get("id", "?")} ({rec.get("status")})'
            except (json.JSONDecodeError, IOError, OSError):
                return 'unreadable thread store (fail-closed)'

    if split['running_tasks'] > 0:
        return 'in-flight topic task(s)'
    if split['open_tasks'] > 0:
        return 'open topic task(s)'

    # Check for unreadable files (fail-closed)
    threads_dir = (paths['pwa_lane_threads_dir']
                   if re.fullmatch(r'0_\d+', topic_key) and 'pwa_lane_threads_dir' in paths
                   else paths['topic_threads_dir'])
    threads_path = os.path.join(threads_dir, f'{topic_key}.json')
    if os.path.exists(threads_path):
        try:
            with open(threads_path, 'r', encoding='utf-8') as f:
                json.load(f)
        except (json.JSONDecodeError, IOError, OSError):
            return 'unreadable thread store (fail-closed)'

    for suffix in ('.running.json', '.json'):
        tasks_path = os.path.join(paths['topic_tasks_dir'], f'{topic_key}{suffix}')
        if os.path.exists(tasks_path):
            try:
                with open(tasks_path, 'r', encoding='utf-8') as f:
                    json.load(f)
            except (json.JSONDecodeError, IOError, OSError):
                return 'unreadable topic-task store (fail-closed)'

    return None


def plan_merges(registry: Dict[str, Dict[str, dict]],
                census: Dict[int, int],
                exempt: Dict[str, str],
                paths: Dict[str, str],
                min_turns: int = MIN_TURNS,
                overlap_threshold: float = OVERLAP_THRESHOLD,
                top_activity_guard: int = TOP_ACTIVITY_GUARD
                ) -> Tuple[List[dict], List[dict]]:
    """Pure candidate derivation. Returns (merges, skipped) — each a list of
    dicts; merges carry source/target keys+names+turns+overlap, skipped carry
    a machine-readable reason. Deterministic: sources iterate by (turns,
    threadId) ascending; a target maximises (overlap, turns, -threadId)."""
    # Flatten registry, parse keys, drop unparseable rows.
    topics: Dict[str, dict] = {}
    thread_owner: Dict[int, List[str]] = {}
    for chat_str, threads in registry.items():
        for thread_str, entry in threads.items():
            key = f'{chat_str}_{thread_str}'
            match = TOPIC_KEY_PATTERN.match(key)
            name = entry.get('name', '') if isinstance(entry, dict) else ''
            if not match or not name:
                continue
            thread_id = int(match.group(2))
            topics[key] = {
                'key': key,
                'chat_id': int(match.group(1)),
                'thread_id': thread_id,
                'name': name,
                'turns': census.get(thread_id, 0),
            }
            thread_owner.setdefault(thread_id, []).append(key)

    collisions = {k for k, owners in thread_owner.items() if len(owners) > 1}
    for key in list(topics):
        if topics[key]['thread_id'] in collisions:
            topics[key]['blocked'] = 'thread-id-collision'

    # Top-activity guard ranks topics with ACTUAL turns only — 0-turn topics
    # never occupy guard slots. Ranked over every topic (including the
    # inactive tail), a quiet day would put its few active topics AND every
    # dormant candidate "in the top 3" and the guard would silently eat the
    # whole feature on exactly the settle-down days it exists for.
    ranked_active = sorted(
        (t for t in topics.values() if t['turns'] > 0),
        key=lambda t: (-t['turns'], t['thread_id']))
    top_guarded = {t['key'] for t in ranked_active[:top_activity_guard]}

    merges: List[dict] = []
    skipped: List[dict] = []
    for topic in sorted(topics.values(), key=lambda t: (t['turns'], t['thread_id'])):
        key = topic['key']
        skip = topic.get('blocked')

        # Thread 0 is the general catch-all — never merged away.
        if skip is None and topic['thread_id'] == 0:
            skip = 'general-topic'
        # EXEMPT.json rows are the operator's hand flag (the
        # operator-created/renamed guard, implemented via the registry that
        # exists on disk).
        if skip is None and key in exempt:
            skip = f'operator-flagged ({exempt[key]})'
        # Activity floor before the activity guard: a topic at/above the floor
        # is skipped as a non-candidate regardless of rank; the guard's own
        # reason is reserved for sub-floor topics the rank protects.
        if skip is None and topic['turns'] >= min_turns:
            skip = f'activity-floor ({topic["turns"]} turns >= {min_turns})'
        if skip is None and key in top_guarded:
            skip = f'top-{top_activity_guard}-by-activity'
        if skip is None:
            active = has_active_records(key, paths)
            if active:
                skip = f'active-records ({active})'

        if skip is not None:
            skipped.append({'topic': key, 'name': topic['name'],
                            'turns': topic['turns'], 'reason': skip})
            continue

        best: Optional[dict] = None
        best_rank: Optional[tuple] = None
        for target in topics.values():
            if target['key'] == key:
                continue
            tkey = target['key']
            if tkey in exempt or target['thread_id'] in collisions:
                continue
            # A target is an established home: at the activity floor itself
            # and strictly larger than the source this run.
            if target['turns'] < min_turns or target['turns'] <= topic['turns']:
                continue
            overlap = title_overlap(topic['name'], target['name'])
            if overlap < overlap_threshold:
                continue
            rank = (overlap, target['turns'], -target['thread_id'])
            if best_rank is None or rank > best_rank:
                best_rank = rank
                best = target
        if best is None:
            skipped.append({'topic': key, 'name': topic['name'],
                            'turns': topic['turns'],
                            'reason': 'no-overlapping-larger-topic'})
            continue

        merges.append({
            'source': key,
            'source_name': topic['name'],
            'source_turns': topic['turns'],
            'target': best['key'],
            'target_name': best['name'],
            'target_turns': best['turns'],
            'overlap': round(best_rank[0], 4),
        })

    return merges, skipped


def brain_path_for(paths: Dict[str, str], topic_key: str) -> str:
    return os.path.join(paths['topic_brains_dir'], topic_key, 'BRAIN.md')


def read_brain(paths: Dict[str, str], topic_key: str) -> Optional[str]:
    path = brain_path_for(paths, topic_key)
    if not os.path.exists(path):
        return None
    with open(path, 'r', encoding='utf-8-sig') as f:
        return f.read()


def write_atomically(content: str, path: str) -> bool:
    """tmp + rename (same convention as topic_brains.py)."""
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
            f.write(content)
        os.replace(tmp, path)
        return True
    except OSError as e:
        print(f'Warning: atomic write failed for {path}: {e}', file=sys.stderr)
        return False


def strip_stamp_lines(content: str) -> str:
    """Remove the finalize-owned stamp line from absorbed content — an
    embedded second stamp inside the target brain could later satisfy
    parse_brain_stamp's first-4096-byte search and misreport the target."""
    return ANY_STAMP_PATTERN.sub('', content, count=1)


def _demote_leading_h1(body: str) -> str:
    """Demote a body's leading '# Title' line to '### Title' so an absorbed
    section never introduces a second H1 into the target brain (fix
    2026-09-25: a source's own title landing after the '## Absorbed' heading
    froze stamp_merge_target's '#'-prefix check into stamping the wrong
    line)."""
    lines = body.split('\n', 1)
    if lines[0].startswith('# ') and not lines[0].startswith('## '):
        lines[0] = '##' + lines[0]
    return '\n'.join(lines)


def append_absorbed_section(paths: Dict[str, str], target_key: str,
                            target_name: str, source_name: str,
                            merged_date: str,
                            source_content: Optional[str]) -> bool:
    """Append the source brain's content under an 'Absorbed from' header.
    Returns True when the target brain now carries the absorption (also True
    when there was no source brain — a one-line pointer is appended so the
    absorption is still discoverable).

    When the target has no brain yet, the written file starts with
    '# <target_name>' (fix 2026-09-25) so stamp_merge_target's '#'-prefix
    check inserts the watermark stamp right after the title instead of
    prepending it before any content. A source body's own leading '# Title'
    is always demoted to '### Title' (both empty- and non-empty-target
    cases) so the brain never carries two H1 headings.

    A falsy `target_name` (None or '' — a caller reading a registry entry
    whose 'name' key is missing OR explicitly null, e.g. `dict.get('name')`)
    NEVER becomes the literal title text: an f-string would otherwise write
    '# None' — a garbage title worse than the raw-id titles this fix
    exists to remove. Falls back to `target_key` (verifier fix 2026-09-25)."""
    if not target_name:
        target_name = target_key
    path = brain_path_for(paths, target_key)
    target_content = read_brain(paths, target_key)
    is_new = target_content is None or target_content.strip() == ''
    if target_content is None:
        target_content = ''
    section = f'\n\n## Absorbed from {source_name} ({merged_date})\n'
    if source_content:
        body = _demote_leading_h1(strip_stamp_lines(source_content).strip('\n'))
        section += '\n' + body + '\n'
    else:
        section += '\n(No topic brain existed for the absorbed topic.)\n'
    if is_new:
        new_content = f'# {target_name}' + section
    else:
        new_content = target_content.rstrip('\n') + section
    return write_atomically(new_content, path)


def stamp_merge_target(paths: Dict[str, str], target_key: str,
                       source_key: str) -> Tuple[bool, str, bool]:
    """Stamp the merge TARGET brain with its watermark stamp (fix 3a,
    2026-09-25: append_absorbed_section alone left targets unstamped, so
    parse_brain_stamp returned None and the topic respooled its full archive
    nightly). covers = max over the existing target stamp's covers, the
    SOURCE brain's stamp covers, and the target's archive max timestamp
    (archive_max_ts); the winning candidate's ORIGINAL string is written
    (offset styles differ on disk). consolidated is preserved from the
    existing stamp when present, else datetime.now(LOCAL_TZ).isoformat() (file-
    local convention, L60). With NO candidate, covers='none' plus a stderr
    warning — an empty value is never written. Returns (write ok, written
    covers, had_stamp). Idempotent under multi-source batches: each merge
    re-runs max(existing, new source) — ordering cannot lose a watermark."""
    path = brain_path_for(paths, target_key)
    content = read_brain(paths, target_key)
    if content is None:
        content = ''
    match = STAMP_PATTERN.search(content)
    had_stamp = match is not None

    candidates: List[Tuple[datetime, str]] = []

    def add_candidate(raw: object) -> None:
        if not isinstance(raw, str) or not raw or raw.startswith('1970-01-01'):
            return
        if raw in ('none', 'consolidated'):  # literal placeholders, not ISO
            return
        try:
            parsed = datetime.fromisoformat(raw.replace('Z', '+00:00'))
        except ValueError:
            return
        if parsed.tzinfo is None:  # defensive: naive value cannot be compared
            return
        candidates.append((parsed, raw))

    if had_stamp:
        add_candidate(match.group(2))
    source_content = read_brain(paths, source_key)
    if source_content is not None:
        source_match = STAMP_PATTERN.search(source_content)
        if source_match:
            add_candidate(source_match.group(2))
    chat_key, _, thread_str = target_key.rpartition('_')
    try:
        add_candidate(archive_max_ts(paths, chat_key, int(thread_str)))
    except ValueError:
        pass  # malformed topic key: no archive candidate

    if candidates:
        covers = max(candidates, key=lambda c: c[0])[1]
    else:
        covers = 'none'
        print(f'Warning: no ISO timestamp candidate for target stamp '
              f'{target_key}; writing covers=none', file=sys.stderr)
    consolidated = match.group(1) if had_stamp else datetime.now(LOCAL_TZ).isoformat()

    content = ANY_STAMP_PATTERN.sub('', content, count=1)
    stamp = f'<!-- topic-brain: consolidated={consolidated} covers={covers} -->\n\n'
    if content.startswith('#'):
        lines = content.split('\n', 1)
        content = lines[0] + '\n' + stamp + (lines[1] if len(lines) > 1 else '')
    else:
        content = stamp + content
    return (write_atomically(content, path), covers, had_stamp)


def stamp_folded_into(paths: Dict[str, str], source_key: str,
                      target_key: str) -> bool:
    """Stamp the source brain folded-into=<target> (INDEX then renders
    'merged -> <target>'). Preserves consolidated/covers; inserts a stamp
    after the first heading when absent — the same mechanics topic_brains.py's
    fold path uses. No source brain = nothing to stamp; True (nothing to do)."""
    path = brain_path_for(paths, source_key)
    content = read_brain(paths, source_key)
    if content is None:
        return True
    match = STAMP_PATTERN.search(content)
    if match:
        updated = re.sub(
            r'<!-- topic-brain: .*? ?-->',
            f'<!-- topic-brain: consolidated={match.group(1)} covers={match.group(2)} '
            f'folded-into={target_key} -->',
            content, count=1)
        return write_atomically(updated, path)
    # Absent stamp (fix 3b, 2026-09-25): compute consolidated/covers from the
    # source's archive watermark — an empty-value stamp parses as no stamp at
    # all and forces a full-archive respool. finalize still advances both
    # values on its next run.
    chat_key, _, thread_str = source_key.rpartition('_')
    try:
        archive_covers = archive_max_ts(paths, chat_key, int(thread_str))
    except ValueError:
        archive_covers = None
    covers = archive_covers or 'none'
    stamp = (f'<!-- topic-brain: consolidated={datetime.now(LOCAL_TZ).isoformat()} '
             f'covers={covers} folded-into={target_key} -->\n\n')
    if content.startswith('#'):
        lines = content.split('\n', 1)
        content = lines[0] + '\n' + stamp + (lines[1] if len(lines) > 1 else '')
    else:
        content = stamp + content
    return write_atomically(content, path)


def append_audit_entry(paths: Dict[str, str], entry: dict) -> None:
    """One consolidation-audit row (same store and shape topic_brains.py
    uses; newline-guarded append)."""
    audit_path = paths['consolidation_audit']
    try:
        with open(audit_path, 'a+b') as f:
            f.seek(0, os.SEEK_END)
            if f.tell() > 0:
                f.seek(-1, os.SEEK_END)
                if f.read(1) != b'\n':
                    f.write(b'\n')
            f.write((json.dumps(entry, ensure_ascii=False) + '\n').encode('utf-8'))
            f.flush()
            os.fsync(f.fileno())
    except OSError as e:
        print(f'Warning: Cannot write audit entry: {e}', file=sys.stderr)


def _acquire_topic_tasks_lock(lock_dir: str) -> bool:
    """Acquire a mkdir-based lock for topic-tasks files (replicates TS safeLockOptions).
    Returns True if acquired, False if all retries exhausted.
    """
    import time as _time
    # Ensure parent directory exists
    parent_dir = os.path.dirname(lock_dir)
    if parent_dir and not os.path.exists(parent_dir):
        try:
            os.makedirs(parent_dir, exist_ok=True)
        except OSError:
            pass
    sleep_s = 0.05
    max_sleep_s = 0.5
    for attempt in range(5):
        try:
            os.mkdir(lock_dir)
            return True
        except (FileExistsError, PermissionError) as refusal:
            # This lock never steals, so the age is unused; the call re-raises a
            # PermissionError that is a real permission problem.
            _refused_lock_age_ms(lock_dir, refusal)
            if attempt == 4:
                return False
            _time.sleep(sleep_s)
            sleep_s = min(sleep_s * 2, max_sleep_s)
    return False


def _release_topic_tasks_lock(lock_dir: str) -> None:
    """Release the topic-tasks lock."""
    try:
        os.rmdir(lock_dir)
    except OSError:
        pass


def rehome_open_topic_tasks(source_key: str, target_key: str,
                            paths: Dict[str, str], now_utc: datetime) -> Dict[str, int]:
    """Re-home open queued tasks from source topic to target topic at fold time.

    Called from merge_topic AFTER registry removal succeeds and BEFORE audit.
    Fail-open: if anything fails, skip the move, print one line, audit
    'anchored-rehome-failed', never crash the merge.

    Returns {'moved': int, 'failed': int}.
    """
    result = {'moved': 0, 'failed': 0}
    topic_tasks_dir = paths['topic_tasks_dir']
    source_path = os.path.join(topic_tasks_dir, f'{source_key}.json')
    target_path = os.path.join(topic_tasks_dir, f'{target_key}.json')

    # Lock discipline: replicate TS proper-lockfile with safeLockOptions('topic-tasks', {retries: 5})
    # Lock dir is the source queue file + '.lock' (TS locks on the queue file itself)
    lock_dir = source_path + '.lock'
    acquired = _acquire_topic_tasks_lock(lock_dir)
    if not acquired:
        print(f'Warning: could not acquire lock for rehome {source_key} -> {target_key}', file=sys.stderr)
        # Fail-open: audit and return
        append_audit_entry(paths, {
            'ts': now_utc.isoformat(),
            'action': 'anchored-rehome-failed',
            'fact_key': source_key,
            'fact_text': (f"'{source_key}' folded: open task re-homing failed (lock acquisition)"),
            'category': 'topic-brain',
            'sink': 'topic-brain',
            'source': 'conversation-archive',
            'superseded_key': target_key,
            'superseded_text': None,
            'conflict_detail': None,
            'evidence': {'tasks': 0, 'reason': 'lock_failed'},
        })
        result['failed'] = 1
        return result

    try:
        # Read source file (absent → nothing to do)
        source_tasks = []
        if os.path.exists(source_path):
            try:
                with open(source_path, 'r', encoding='utf-8') as f:
                    source_tasks = json.load(f)
            except (json.JSONDecodeError, IOError, OSError):
                # Corrupt JSON → fail-open skip + audit
                append_audit_entry(paths, {
                    'ts': now_utc.isoformat(),
                    'action': 'anchored-rehome-failed',
                    'fact_key': source_key,
                    'fact_text': (f"'{source_key}' folded: open task re-homing failed (corrupt source)"),
                    'category': 'topic-brain',
                    'sink': 'topic-brain',
                    'source': 'conversation-archive',
                    'superseded_key': target_key,
                    'superseded_text': None,
                    'conflict_detail': None,
                    'evidence': {'tasks': 0, 'reason': 'corrupt_source'},
                })
                result['failed'] = 1
                return result

        if not source_tasks:
            return result  # Nothing to move

        # Ensure target file exists (seed with [] if absent, like TS)
        if not os.path.exists(target_path):
            try:
                with open(target_path, 'w', encoding='utf-8', newline='\n') as f:
                    f.write('[]\n')
            except OSError:
                pass  # If we can't seed, the append below will create it

        # Read target file
        target_tasks = []
        if os.path.exists(target_path):
            try:
                with open(target_path, 'r', encoding='utf-8') as f:
                    target_tasks = json.load(f)
            except (json.JSONDecodeError, IOError, OSError):
                target_tasks = []

        # Append source tasks to target (byte-unchanged, validated at append time)
        target_tasks.extend(source_tasks)

        # Write both files atomically (temp + replace)
        # Source becomes [] (emptied, NOT deleted — keeps seed shape TS readers expect)
        try:
            # Write target first
            target_tmp = target_path + '.tmp'
            with open(target_tmp, 'w', encoding='utf-8', newline='\n') as f:
                json.dump(target_tasks, f, ensure_ascii=False)
                f.write('\n')
            os.replace(target_tmp, target_path)

            # Write source as empty array
            source_tmp = source_path + '.tmp'
            with open(source_tmp, 'w', encoding='utf-8', newline='\n') as f:
                f.write('[]\n')
            os.replace(source_tmp, source_path)

            result['moved'] = len(source_tasks)
        except OSError:
            # Write failed - fail-open
            append_audit_entry(paths, {
                'ts': now_utc.isoformat(),
                'action': 'anchored-rehome-failed',
                'fact_key': source_key,
                'fact_text': (f"'{source_key}' folded: open task re-homing failed (write error)"),
                'category': 'topic-brain',
                'sink': 'topic-brain',
                'source': 'conversation-archive',
                'superseded_key': target_key,
                'superseded_text': None,
                'conflict_detail': None,
                'evidence': {'tasks': len(source_tasks), 'reason': 'write_failed'},
            })
            result['failed'] = 1
            return result

        # Audit success
        # Need source/target names for the audit text - we'll get them from registry
        source_name = source_key
        target_name = target_key
        # Try to get names from registry if available
        chat_key = source_key.rsplit('_', 1)[0]
        thread_key = source_key.rsplit('_', 1)[1]
        source_entry = registry.get(chat_key, {}).get(thread_key) if 'registry' in locals() else None
        if source_entry and isinstance(source_entry, dict):
            source_name = str(source_entry.get('name') or source_key)

        chat_key_t = target_key.rsplit('_', 1)[0]
        thread_key_t = target_key.rsplit('_', 1)[1]
        target_entry = registry.get(chat_key_t, {}).get(thread_key_t) if 'registry' in locals() else None
        if target_entry and isinstance(target_entry, dict):
            target_name = str(target_entry.get('name') or target_key)

        append_audit_entry(paths, {
            'ts': now_utc.isoformat(),
            'action': 'anchored-rehomed',
            'fact_key': source_key,
            'fact_text': (f"'{source_name}' folded: {result['moved']} open task(s) re-homed to "
                          f"'{target_name}' ({target_key})"),
            'category': 'topic-brain',
            'sink': 'topic-brain',
            'source': 'conversation-archive',
            'superseded_key': target_key,
            'superseded_text': None,
            'conflict_detail': None,
            'evidence': {'tasks': result['moved']},
        })
        return result
    finally:
        _release_topic_tasks_lock(lock_dir)


def merge_lineage_breadcrumb(entry: dict, deleted_key: str, split_at: str
                             ) -> None:
    """FENCE 2 (verifier finding C1, 2026-11-17): the surviving merge target
    of a deleted chat-'0' successor row gains a lineage breadcrumb pointing at
    the deleted row, so route_task.remap_dead_destination and the fallback's
    successorForDeadTopic keep resolving any old key whose successor got
    merged (both consumers match lineage.parent one hop, newest splitAt wins).
    An existing lineage map with the SAME parent is an idempotent no-op; a
    DIFFERENT existing parent is never overwritten — the new breadcrumb
    appends to a `lineage_chain` list instead."""
    existing = entry.get('lineage')
    if isinstance(existing, dict) and existing.get('parent') == deleted_key:
        return
    if not isinstance(existing, dict) or not existing:
        entry['lineage'] = {'parent': deleted_key, 'splitAt': split_at}
        return
    chain = entry.get('lineage_chain')
    if not isinstance(chain, list):
        entry['lineage_chain'] = []
        chain = entry['lineage_chain']
    chain.append({'parent': deleted_key, 'splitAt': split_at})


def merge_topic(merge: dict, registry: Dict[str, Dict[str, dict]],
                registry_path: str, paths: Dict[str, str],
                merged_date: str, now_utc: datetime) -> dict:
    """Execute one merge. Fail-closed order: target brain append, target
    watermark stamp, source stamp, THEN registry removal, then re-home open
    tasks, then audit — a failure before the registry step leaves the topic
    registered (worst case: an extra absorbed section in the target, still
    correct because the topic stayed registered). Re-homing is fail-open:
    even if it fails, the merge stays ok. A chat-'0' merge also stamps the
    surviving target with a lineage breadcrumb pointing at the deleted row
    (merge_lineage_breadcrumb — FENCE 2, 2026-11-17)."""
    source_key, target_key = merge['source'], merge['target']
    source_content = read_brain(paths, source_key)

    if not append_absorbed_section(paths, target_key, merge['target_name'],
                                   merge['source_name'], merged_date,
                                   source_content):
        return {**merge, 'ok': False, 'error': 'target brain write failed'}
    stamped, target_covers, target_had_stamp = stamp_merge_target(
        paths, target_key, source_key)
    if not stamped:
        return {**merge, 'ok': False, 'error': 'target brain stamp failed'}
    if not stamp_folded_into(paths, source_key, target_key):
        return {**merge, 'ok': False, 'error': 'source brain stamp failed'}

    chat_key = source_key.rsplit('_', 1)[0]
    thread_key = source_key.rsplit('_', 1)[1]
    split_at = now_utc.isoformat()
    t_chat, _, t_thread = target_key.rpartition('_')

    def apply_merge_pop(fresh: Dict[str, Dict[str, dict]]) -> None:
        fresh.get(chat_key, {}).pop(thread_key, None)
        # FENCE 2: only chat-'0' merges leave a breadcrumb — a telegram-scope
        # merge's surviving row is frozen history and remap successors live
        # only in chat '0'.
        if chat_key == '0':
            target = fresh.get(t_chat, {}).get(t_thread)
            if isinstance(target, dict):
                merge_lineage_breadcrumb(target, source_key, split_at)

    target_in_memory = registry.get(t_chat, {}).get(t_thread)
    registry.get(chat_key, {}).pop(thread_key, None)
    if chat_key == '0' and isinstance(target_in_memory, dict):
        merge_lineage_breadcrumb(target_in_memory, source_key, split_at)
    try:
        update_registry_locked(registry_path, apply_merge_pop)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        return {**merge, 'ok': False,
                'error': f'registry write failed (topic still registered): {e}'}

    # Re-home open queued tasks (fail-open — merge stays ok even when this fails)
    rehome_open_topic_tasks(source_key, target_key, paths, now_utc)

    append_audit_entry(paths, {
        'ts': now_utc.isoformat(),
        'action': 'topic-merged',
        'fact_key': source_key,
        'fact_text': (f"'{merge['source_name']}' ({merge['source_turns']} turns) "
                      f"merged into '{merge['target_name']}' ({target_key})"),
        'category': 'topic-brain',
        'sink': 'topic-brain',
        'source': 'conversation-archive',
        'superseded_key': target_key,
        'superseded_text': None,
        'conflict_detail': None,
        'target_stamp': {'covers': target_covers, 'had_stamp': target_had_stamp},
    })
    return {**merge, 'ok': True}


def run(pa_home: Optional[str] = None, min_turns: int = MIN_TURNS,
        overlap_threshold: float = OVERLAP_THRESHOLD,
        window_hours: float = WINDOW_HOURS,
        top_activity_guard: int = TOP_ACTIVITY_GUARD,
        dry_run: bool = False) -> int:
    now_utc = datetime.now(timezone.utc)
    pa_home = pa_home or resolve_pa_home()
    paths = resolve_paths(pa_home)

    try:
        registry = operator_view(load_registry(paths['topic_names']))
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f'ABORT: cannot read topic-names registry ({e}) — merging requires '
              'the full registry', file=sys.stderr)
        return 1

    census = census_turns(paths['conversation_history'], now_utc, window_hours)
    exempt = load_exempt_registry(paths['exempt_registry'])
    merges, skipped = plan_merges(registry, census, exempt, paths,
                                  min_turns=min_turns,
                                  overlap_threshold=overlap_threshold,
                                  top_activity_guard=top_activity_guard)

    results: List[dict] = []
    if not dry_run:
        for merge in merges:
            merged_date = now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d')
            result = merge_topic(merge, registry, paths['topic_names'], paths,
                                 merged_date, now_utc)
            results.append(result)
            if result['ok']:
                print(f"merged '{result['source_name']}' ({result['source_turns']} turns) "
                      f"into '{result['target_name']}' "
                      f"(overlap {result['overlap']})")
            else:
                print(f"FAILED merge of '{result['source_name']}': {result['error']}",
                      file=sys.stderr)
    else:
        results = [{**m, 'ok': True, 'dry_run': True} for m in merges]

    summary = {
        'dry_run': dry_run,
        'census_topics': len({tid for tid in census if tid > 0}),
        'window_hours': window_hours,
        'min_turns': min_turns,
        'overlap_threshold': overlap_threshold,
        'merged': [r for r in results if r['ok']],
        'failed': [r for r in results if not r['ok']],
        'skipped': skipped,
    }
    # Phase-4 taxonomy pass (spec §4.7): AFTER the fragment merges, never
    # instead of them; a crash here must not break the fragment path.
    taxonomy_summary: dict = {'decisions': [], 'refused': [], 'deferred': []}
    try:
        taxonomy_summary = run_taxonomy_pass(
            paths, registry, read_topics_config(pa_home), now_utc,
            dry_run=dry_run, census=census)
    except Exception as exc:  # noqa: BLE001 — the nightly path stays green
        print(f'Warning: taxonomy pass failed: {exc}', file=sys.stderr)
        taxonomy_summary = {'error': str(exc)[:120]}
    summary['taxonomy'] = taxonomy_summary
    # Unified routing brain phase D (PLAN §2.9): per-name PWA lanes adopt an
    # area identity. A crash here must not break the nightly path.
    try:
        if dry_run:
            adopted = adopt_pwa_lane_areas(copy.deepcopy(registry))
        else:
            adopted = []
            update_registry_locked(paths['topic_names'],
                                   lambda reg: adopted.extend(adopt_pwa_lane_areas(reg)))
        summary['pwa_area_adoption'] = adopted
    except Exception as exc:  # noqa: BLE001 — the nightly path stays green
        print(f'Warning: pwa area adoption failed: {exc}', file=sys.stderr)
        summary['pwa_area_adoption'] = {'error': str(exc)[:120]}
    print('TOPIC_CONSOLIDATION_RESULT: ' + json.dumps(summary, ensure_ascii=False))
    return 0 if not summary['failed'] else 1


def cmd_merge(args: argparse.Namespace) -> int:
    """`merge` subcommand (WP-D, 2026-09-23): operator-chosen pairs, same
    postconditions as the census path — the EXISTING merge_topic internals do
    every write (absorbed section, folded-into stamp, registry removal, audit
    row; fail-closed order preserved). Dry-run default; per-pair fail-soft
    (SKIP/FAILED lines); summary `TOPIC_MERGE_RESULT: merged=<n> failed=<m>
    skipped=<k>`; exit 1 only on failed>0.

    --create-target mints an absent target as a pwa lane through
    `pa conversation mint` (with --target-name/--target-description);
    --target-name renames an EXISTING `0_` target in the registry in the same
    run. A telegram-keyed target is frozen: its pair is SKIPPED."""
    sources: List[str] = args.sources
    targets: List[str] = args.targets
    if len(sources) != len(targets):
        print(f'ERROR: each --from needs exactly one --into (got {len(sources)} '
              f'sources, {len(targets)} targets)')
        return 1

    pa_home = resolve_pa_home()
    paths = resolve_paths(pa_home)
    try:
        registry = operator_view(load_registry(paths['topic_names']))
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f'ABORT: cannot read topic-names registry ({e}) — merging requires '
              'the full registry', file=sys.stderr)
        return 1
    now_utc = datetime.now(timezone.utc)
    merged_date = now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d')

    target_names: List[Optional[str]] = list(args.target_names or [])
    target_descriptions: List[Optional[str]] = list(args.target_descriptions or [])

    # ── plan/validate every pair first (read-only) ──
    plans: List[dict] = []
    skipped = 0
    for i, (source_key, target_key) in enumerate(zip(sources, targets)):
        name_i = target_names[i].strip() if i < len(target_names) else None
        desc_i = target_descriptions[i].strip() if i < len(target_descriptions) else None

        for key in (source_key, target_key):
            if not TOPIC_KEY_PATTERN.match(key):
                print(f'SKIP {key}: malformed topic key (expected <chatId>_<threadId>)')
                skipped += 1
                break
        else:
            source_entry = _registry_entry(registry, source_key)
            if source_entry is None:
                print(f'SKIP {source_key}: source not in the registry')
                skipped += 1
            elif source_key == target_key:
                print(f'SKIP {source_key}: source and target are the same topic')
                skipped += 1
            elif folded_into_of(paths, source_key):
                print(f'SKIP {source_key}: already merged '
                      f'(folded-into={folded_into_of(paths, source_key)})')
                skipped += 1
            else:
                # Guard: check for live records (same stance as census path)
                split = active_records_split(source_key, paths)
                if split['live_threads'] > 0 or split['running_tasks'] > 0:
                    # Build reason string matching has_active_records wording
                    reason_parts = []
                    if split['live_threads'] > 0:
                        # Get the specific thread info for the reason
                        threads_dir = (paths['pwa_lane_threads_dir']
                                       if re.fullmatch(r'0_\d+', source_key) and 'pwa_lane_threads_dir' in paths
                                       else paths['topic_threads_dir'])
                        threads_path = os.path.join(threads_dir, f'{source_key}.json')
                        if os.path.exists(threads_path):
                            try:
                                with open(threads_path, 'r', encoding='utf-8') as f:
                                    records = json.load(f)
                                if isinstance(records, dict):
                                    for rec in records.values():
                                        if isinstance(rec, dict) and rec.get('status') in LIVE_THREAD_STATUSES:
                                            reason_parts.append(f'live orchestrator thread {rec.get("id", "?")} ({rec.get("status")})')
                            except (json.JSONDecodeError, IOError, OSError):
                                reason_parts.append('unreadable thread store (fail-closed)')
                    if split['running_tasks'] > 0:
                        reason_parts.append('in-flight topic task(s)')
                    reason = '; '.join(reason_parts)
                    print(f'SKIP {source_key}: live records ({reason}); drain and re-run')
                    skipped += 1
                    continue
                # Source with ONLY open_tasks is planned normally, with rehome flag
                target_entry = _registry_entry(registry, target_key)
                plan = {'source': source_key, 'target': target_key,
                        'source_name': source_entry.get('name', ''),
                        'create': False, 'rename_to': None,
                        'rehome': split['open_tasks'] > 0,
                        'rehome_count': split['open_tasks']}
                if target_entry is not None:
                    plan['target_name'] = target_entry.get('name', '')
                    if name_i is not None:
                        if not validate_topic_name(name_i):
                            print(f'SKIP {source_key}: invalid target name {name_i!r} '
                                  f'(Title-Case noun phrase, 1-5 words, '
                                  f'<={TOPIC_NAME_MAX} chars, no sentence punctuation)')
                            skipped += 1
                            continue
                        chat_key = target_key.rpartition('_')[0]
                        owner = _existing_thread_for_name(registry, chat_key, name_i)
                        if owner is not None and f'{chat_key}_{owner}' != target_key:
                            print(f'SKIP {source_key}: name {name_i!r} collides with '
                                  f'existing topic {chat_key}_{owner}')
                            skipped += 1
                            continue
                        plan['rename_to'] = name_i
                else:
                    if not args.create_target:
                        print(f'SKIP {source_key}: target {target_key} not in the '
                              'registry (pass --create-target)')
                        skipped += 1
                        continue
                    if not name_i or not desc_i:
                        print(f'SKIP {source_key}: --create-target requires '
                              '--target-name and --target-description for '
                              f'{target_key}')
                        skipped += 1
                        continue
                    if not validate_topic_name(name_i):
                        print(f'SKIP {source_key}: invalid target name {name_i!r} '
                              f'(Title-Case noun phrase, 1-5 words, '
                              f'<={TOPIC_NAME_MAX} chars, no sentence punctuation)')
                        skipped += 1
                        continue
                    chat_key = target_key.rpartition('_')[0]
                    owner = _existing_thread_for_name(registry, chat_key, name_i)
                    if owner is not None:
                        print(f'SKIP {source_key}: name {name_i!r} collides with '
                              f'existing topic {chat_key}_{owner}')
                        skipped += 1
                        continue
                    plan['create'] = True
                    plan['target_name'] = name_i
                    plan['create_description'] = desc_i
                plans.append(plan)

    if not args.yes:
        for plan in plans:
            line = (f"MERGE {plan['source']} ('{plan['source_name']}') -> "
                    f"{plan['target']} ('{plan['target_name']}')")
            if plan['create']:
                line = f"CREATE {plan['target']} as '{plan['target_name']}' + {line}"
            elif plan['rename_to']:
                line = f"RENAME {plan['target']} to '{plan['rename_to']}' + {line}"
            print(line)
        print(f'DRY-RUN: {len(plans)} merge(s) planned (pass --yes to apply)')
        return 0

    # ── execute: per-pair fail-soft ──
    merged = failed = 0
    for plan in plans:
        source_key, target_key = plan['source'], plan['target']
        chat_key, _, thread_key = target_key.rpartition('_')
        try:
            if plan['create']:
                # mint OUTSIDE the registry lock: the TS spine takes it.
                try:
                    _status, minted_key = mint_pwa_lane(
                        plan['target_name'], plan['create_description'], pa_home)
                except RuntimeError as exc:
                    failed += 1
                    print(f'FAILED {source_key}: pwa lane mint failed ({exc})')
                    continue
                mck, _, mtk = minted_key.rpartition('_')
                minted_entry = _registry_entry(_fresh_registry(paths), minted_key)
                registry.setdefault(mck, {})[mtk] = dict(minted_entry) if minted_entry else {
                    'name': plan['target_name'],
                    'description': plan['create_description'],
                    'channel': 'pwa'}
                target_key = minted_key
                plan['target'] = target_key
                # A freshly minted topic has no brain dir yet — the census
                # path only ever merges into an established target.
                os.makedirs(os.path.dirname(brain_path_for(paths, target_key)),
                            exist_ok=True)
                print(f"created target '{plan['target_name']}' ({target_key})")
            elif plan['rename_to']:
                if chat_key != '0':
                    skipped += 1
                    print(f'SKIPPED {source_key}: target {target_key} is a frozen '
                          'telegram-keyed row (rename refused)')
                    continue
                new_name = plan['rename_to']

                def apply_rename(fresh: Dict[str, Dict[str, dict]],
                                 k=chat_key, t=thread_key) -> None:
                    entry = _registry_entry(fresh, f'{k}_{t}')
                    if isinstance(entry, dict):
                        entry['name'] = new_name
                    else:
                        fresh.setdefault(k, {})[t] = {'name': new_name}

                entry = _registry_entry(registry, target_key)
                if entry is not None:
                    entry['name'] = plan['rename_to']
                update_registry_locked(paths['topic_names'], apply_rename)
                print(f"renamed target to '{plan['rename_to']}' ({target_key})")

            if _registry_entry(registry, source_key) is None:
                print(f'SKIP {source_key}: source not in the registry')
                skipped += 1
                continue
            census = census_turns(paths['conversation_history'], now_utc,
                                  WINDOW_HOURS)
            merge = {'source': source_key, 'target': target_key,
                     'source_name': plan['source_name'],
                     'source_turns': census.get(
                         int(source_key.rpartition('_')[2]), 0),
                     'target_name': plan['target_name']}
            result = merge_topic(merge, registry, paths['topic_names'], paths,
                                 merged_date, now_utc)
            if result['ok']:
                merged += 1
                print(f"merged '{result['source_name']}' ({source_key}) into "
                      f"'{result['target_name']}' ({result['target']})")
            else:
                failed += 1
                print(f"FAILED {source_key}: {result['error']}")
        except (RuntimeError, OSError, ValueError) as exc:
            failed += 1
            print(f'FAILED {source_key}: {exc}')

    print(f'TOPIC_MERGE_RESULT: merged={merged} failed={failed} skipped={skipped}')
    return 1 if failed > 0 else 0


# ── Fixed-taxonomy engine (phase-4 WP-D, spec 2026-09-26 §4.7/§4.8) ──────────
# Fully-automatic decision table (fold/add/split/merge/rename/retire/hide)
# behind evidence thresholds, cadence gates and oscillation guards. Every
# decision is audited to consolidation-audit.jsonl with kind 'taxonomy'
# ('migration' for the migrate subcommand). No LLM involvement — names come
# from the derive_topic_name sync twin below, never from a model. The engine
# is FULLY AUTOMATIC: no operator approvals; migration batches ≤5 merges per
# night, exempt from the decision caps; migration decisions are undoable for
# 7 days.

TOPICS_DEFAULTS = {
    'mint_policy': 'fixed',
    'add_min_conversations': 5,
    'add_window_days': 14,
    'split_min_conversations': 5,
    'split_traffic_days': 30,
    'split_min_brain_bytes': 8192,
    'merge_overlap': 0.5,
    'retire_days': 90,
    'hide_days': 90,
    'max_decisions_per_run': 3,
    'cooldown_days': 14,
    'reversal_guard_days': 90,
    'immunity_days': 30,
}
TOPICS_CONSOLIDATION_KEYS = frozenset(
    k for k in TOPICS_DEFAULTS if k != 'mint_policy')

# merge(areas) evidence window and the split traffic-arm floor are PINNED
# numbers in the decision table (spec §4.7) — deliberately not config knobs.
MERGE_WINDOW_DAYS = 30
SPLIT_TRAFFIC_MIN = 40

# Cross-run cadence memory ("same cluster seen on ≥ 2 consecutive runs").
# The audit trail holds DECISIONS only; pending-candidate fingerprints need
# their own runtime state (spec names no store for it — this file lives in
# PA_HOME, never in the repo).
TAXONOMY_STATE_FILE = 'taxonomy-run-state.json'

# The universal seed (spec §4.2 exact rows) as a framework constant: the
# matcher needs seed aliases + ranks (rank is template-only metadata, NOT in
# the registry), and migrate's seed night mints missing rows from it.
SEED_AREAS = [
    {'name': 'Health', 'seed_id': 'health', 'rank': 1,
     'description': 'Medical care, symptoms, medications, lab results, sleep, mental wellbeing, diet as a health goal or condition.',
     'aliases': ['health', 'medical', 'doctor', 'symptoms', 'medication', 'sleep', 'therapy']},
    {'name': 'Fitness & Sport', 'seed_id': 'fitness-sport', 'rank': 2,
     'description': 'Training, workouts, races, activity data, sports gear.',
     'aliases': ['fitness', 'workout', 'training', 'race', 'running', 'sport', 'gym']},
    {'name': 'Family & Relationships', 'seed_id': 'family-relationships', 'rank': 3,
     'description': 'Partner, children, parents, relatives, friends, celebrations, ancestry.',
     'aliases': ['family', 'partner', 'children', 'parents', 'relatives', 'friends', 'ancestry', 'genealogy']},
    {'name': 'Pets', 'seed_id': 'pets', 'rank': 4,
     'description': 'Animals in the household: care, vets, food, supplies.',
     'aliases': ['pets', 'dog', 'cat', 'vet', 'veterinary']},
    {'name': 'Home & Property', 'seed_id': 'home-property', 'rank': 5,
     'description': 'House, rent or mortgage, utilities, repairs, appliances, land and garden, vehicles.',
     'aliases': ['home', 'house', 'property', 'rent', 'mortgage', 'utilities', 'repairs', 'garden', 'vehicle', 'farm']},
    {'name': 'Money', 'seed_id': 'money', 'rank': 6,
     'description': 'Banking, bills and charges, budgets, cards, investments, insurance, accounting, tax amounts and payments.',
     'aliases': ['money', 'bank', 'banking', 'bills', 'budget', 'card', 'investment', 'investments', 'insurance', 'accounting', 'payslip', 'refund']},
    {'name': 'Work & Business', 'seed_id': 'work-business', 'rank': 7,
     'description': 'Employer or clients, projects, invoices, professional obligations, career.',
     'aliases': ['work', 'business', 'client', 'invoice', 'career', 'coding', 'debugging', 'project']},
    {'name': 'Legal & Admin', 'seed_id': 'legal-admin', 'rank': 8,
     'description': 'Identity documents, registrations, tax filings and notices, compliance, contracts, government services.',
     'aliases': ['legal', 'compliance', 'tax filing', 'registration', 'contract', 'government', 'passport', 'license']},
    {'name': 'Travel & Local', 'seed_id': 'travel-local', 'rank': 9,
     'description': 'Trips, bookings, itineraries, commuting, outings and places nearby.',
     'aliases': ['travel', 'trip', 'booking', 'itinerary', 'commute', 'nearby', 'local', 'weather']},
    {'name': 'Shopping', 'seed_id': 'shopping', 'rank': 10,
     'description': 'Choosing and buying things, orders, deliveries, returns, choosing or cancelling subscriptions.',
     'aliases': ['shopping', 'buy', 'purchase', 'order', 'delivery', 'return', 'subscription']},
    {'name': 'Food & Cooking', 'seed_id': 'food-cooking', 'rank': 11,
     'description': 'Recipes, meal plans, groceries, restaurants, eating out.',
     'aliases': ['food', 'recipe', 'cooking', 'meal', 'groceries', 'restaurant', 'eating out']},
    {'name': 'Learning & Research', 'seed_id': 'learning-research', 'rank': 12,
     'description': 'Courses, reading, investigations, reference questions, curiosity.',
     'aliases': ['learning', 'research', 'course', 'reading', 'study', 'reference', 'investigation']},
    {'name': 'Technology & Accounts', 'seed_id': 'technology-accounts', 'rank': 13,
     'description': 'Devices, software, home tech, online accounts and sign-ins (not the assistant itself).',
     'aliases': ['device', 'software', 'accounts', 'sign-in', 'password', 'wifi', 'backup', 'integration']},
    {'name': 'Leisure & Hobbies', 'seed_id': 'leisure-hobbies', 'rank': 14,
     'description': 'Entertainment, media, games, hobbies, creative projects, events.',
     'aliases': ['leisure', 'hobby', 'games', 'movies', 'music', 'entertainment', 'creative']},
    {'name': 'Community & Culture', 'seed_id': 'community-culture', 'rank': 15,
     'description': 'Faith and observances, festivals and traditions, volunteering, civic and community life.',
     'aliases': ['community', 'festival', 'tradition', 'faith', 'reading', 'volunteering', 'civic']},
    {'name': 'Assistant', 'seed_id': 'assistant', 'rank': 16,
     'description': 'The assistant itself: how it works, change requests, problems, settings, feedback.',
     'aliases': ['assistant', 'pa support', 'pa-support', 'bot support', 'skills', 'scheduler', 'worker', 'voice-inbox', 'backlog']},
]
SEED_BY_ID = {s['seed_id']: s for s in SEED_AREAS}
SEED_RANK = {s['seed_id']: s['rank'] for s in SEED_AREAS}
SEED_UNRANKED = len(SEED_AREAS) + 1000  # non-seed areas sort last on rank

# Encoded pair rules (spec §4.2, pinned verbatim mechanics): each head token
# belongs to the head-target seed by default; a context's co-occurrence hands
# the token to the context target instead.
PAIR_RULE_HEADS = {'diet': 'health', 'subscription': 'shopping',
                   'tax': 'legal-admin'}
PAIR_RULE_HEAD_CONTEXT = {
    'diet': frozenset({'condition', 'goal', 'symptom', 'medication', 'health'}),
    'subscription': frozenset({'choose', 'cancel', 'canceling', 'start'}),
    'tax': frozenset({'filing', 'notice', 'return'}),
}
PAIR_RULE_CONTEXTS = {
    'diet': [('food-cooking', frozenset({'meal', 'recipe', 'food', 'grocery'}))],
    'subscription': [('money', frozenset({'charge', 'billed', 'refund', 'payment'}))],
    'tax': [('money', frozenset({'amount', 'payment', 'refund', 'paid'}))],
}


def read_topics_config(pa_home: str) -> dict:
    """The `topics:` block from <pa_home>/config.yaml (spec §4.1/RQ1): stdlib
    bounded line-scanner, the read_mint_policy twin extended to the full block
    (NO PyYAML, NO subprocess). Defaults from TOPICS_DEFAULTS; a missing file
    or block means ALL defaults silently; any invalid value warns once to
    stderr ([WARN] + the key) and keeps the default. Never raises."""
    config = dict(TOPICS_DEFAULTS)
    config['hidden_areas'] = []
    path = os.path.join(pa_home, 'config.yaml')
    try:
        with open(path, encoding='utf-8') as fh:
            lines = fh.readlines()
    except OSError:
        return config

    def scalar(raw: str) -> str:
        value = raw.split('#', 1)[0].strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('\'', '"'):
            value = value[1:-1]
        return value.strip()

    warned: Set[str] = set()

    def warn_once(key: str, detail: str) -> None:
        if key in warned:
            return
        warned.add(key)
        print(f'[WARN] topics.{key}: {detail}; keeping default', file=sys.stderr)

    block: List[Tuple[int, str]] = []
    in_topics = False
    for raw_line in lines:
        line = raw_line.rstrip('\r\n')
        if not line.strip():
            continue
        stripped = line.strip()
        if stripped.startswith('#'):
            continue
        indent = len(line) - len(line.lstrip(' '))
        if indent == 0:
            if in_topics:
                break  # the block ends at the first non-indented line
            in_topics = re.match(r'^topics:\s*(#.*)?$', stripped) is not None
            continue
        if in_topics:
            block.append((indent, stripped))

    if not block:
        return config
    base_indent = block[0][0]
    i = 0
    while i < len(block):
        indent, stripped = block[i]
        key, sep, rest = stripped.partition(':')
        i += 1
        if not sep:
            continue
        key = key.strip()
        if key == 'mint_policy':
            value = scalar(rest)
            if value in ('fixed', 'open'):
                config['mint_policy'] = value
            elif value:
                warn_once('mint_policy', f'invalid value {value!r}')
        elif key == 'hidden_areas':
            while i < len(block) and block[i][0] > indent:
                item = block[i][1]
                if item.startswith('- '):
                    config['hidden_areas'].append(scalar(item[2:]))
                i += 1
        elif key == 'consolidation':
            while i < len(block) and block[i][0] > indent:
                c_key, c_sep, c_rest = block[i][1].partition(':')
                i += 1
                if not c_sep:
                    continue
                c_key = c_key.strip()
                if c_key not in TOPICS_CONSOLIDATION_KEYS:
                    continue
                raw = scalar(c_rest)
                try:
                    num = float(raw)
                    if num != num or num in (float('inf'), float('-inf')):
                        raise ValueError(raw)
                except ValueError:
                    warn_once(c_key, f'invalid value {raw!r}')
                    continue
                config[c_key] = (num if c_key == 'merge_overlap' or not float(num).is_integer()
                                 else int(num))
    return config


def is_route_candidate_entry(entry: object) -> bool:
    """Twin of pa/src/lib/topic-registry.ts isRouteCandidateEntry: ops rows
    and hidden rows are never routing candidates; kind absent ⇒ standing ⇒
    candidate; bucket rows ARE candidates."""
    return (isinstance(entry, dict) and entry.get('kind') != 'ops'
            and entry.get('hidden') is not True)


def token_containment(tokens_a: Set[str], tokens_b: Set[str]) -> float:
    """containment(A in B) = |A ∩ B| / |A| — the fraction of A's tokens found
    in B (spec §4.7, pinned once for the whole taxonomy pass)."""
    if not tokens_a:
        return 0.0
    return len(tokens_a & tokens_b) / len(tokens_a)


def area_tokens(entry: dict) -> Set[str]:
    """An area's matching token set: the registry `tokens` (aliases, each
    tokenized — multi-word aliases split like conversations do) ∪ the name's
    tokens ∪ the seed aliases (seed entries reuse-stamped without a tokens
    field still match) ∪ pair-rule head tokens owned by this seed."""
    tokens: Set[str] = set()
    raw_tokens = entry.get('tokens')
    if isinstance(raw_tokens, list):
        for alias in raw_tokens:
            if isinstance(alias, str):
                tokens |= tokenize(alias)
    tokens |= tokenize(str(entry.get('name') or ''))
    seed = SEED_BY_ID.get(entry.get('seed_id')) if entry.get('seed_id') else None
    if seed:
        for alias in seed['aliases']:
            tokens |= tokenize(alias)
    for head, target in PAIR_RULE_HEADS.items():
        if entry.get('seed_id') == target:
            tokens |= tokenize(head)
    return tokens


def _pair_rule_owner(token: str, conv_tokens: Set[str]) -> str:
    """Which seed_id owns a pair-rule head token for this conversation
    (spec §4.2 mechanics, pinned): the head context wins, else the matching
    context target, else the head default."""
    if conv_tokens & PAIR_RULE_HEAD_CONTEXT.get(token, frozenset()):
        return PAIR_RULE_HEADS[token]
    for target, context in PAIR_RULE_CONTEXTS.get(token, []):
        if conv_tokens & context:
            return target
    return PAIR_RULE_HEADS[token]


def match_area(conv_tokens: Set[str], areas: Dict[str, dict], cfg: dict
               ) -> Optional[Tuple[str, dict]]:
    """Best standing area whose token set is contained in `conv_tokens` with
    containment ≥ merge_overlap (the fold direction). Tie-break (§4.2): (a)
    most matched alias tokens, (b) encoded pair rules, (c) lower seed rank,
    then the key. Returns (key, entry) or None."""
    overlap = cfg['merge_overlap']
    best: Optional[Tuple[tuple, str, dict]] = None
    for key, entry in sorted(areas.items()):
        tokens = area_tokens(entry)
        if not tokens:
            continue
        matched = tokens & conv_tokens
        # Encoded pair rules: a contested head token counts only for the
        # seed the rules hand it to in THIS conversation's context — the
        # context owner gains it, every other area loses it.
        for head in PAIR_RULE_HEADS:
            if head in conv_tokens:
                owner = _pair_rule_owner(head, conv_tokens)
                if entry.get('seed_id') == owner:
                    matched = matched | {head}
                elif head in matched:
                    matched = matched - {head}
        containment = len(matched) / len(tokens)
        if containment < overlap:
            continue
        rank_key = (
            len(matched),                       # (a) longest alias span
            -SEED_RANK.get(entry.get('seed_id'), SEED_UNRANKED),  # (c) rank
            )
        if best is None or rank_key > best[0]:
            best = (rank_key, key, entry)
    if best is None:
        return None
    return best[1], best[2]


def ledger_area_conversations(pa_home: str, topic_key: str, window_days: float,
                              now_utc: datetime) -> List[Tuple[str, str]]:
    """Distinct voice-inbox ledger conversations whose NEWEST task (within the
    window) routed to `topic_key`, as (conversation_id, request_text) pairs —
    the C4 traffic-evidence reader. Read-only sqlite (busy_timeout 250 ms);
    a missing file, missing schema or ANY failure returns [] — traffic
    evidence 0 for every topic that run (the split traffic arm then never
    fires; the merge census arm is unaffected)."""
    path = os.path.join(pa_home, 'voice-inbox', 'ledger.sqlite')
    if not os.path.exists(path):
        return []
    cutoff = now_utc - timedelta(days=window_days)
    try:
        import sqlite3
        conn = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=0.25)
        try:
            conn.execute('PRAGMA busy_timeout = 250')
            select = ('SELECT conversation_id, routed_to, request_text, '
                      'updated_at, task_id '
                      'FROM tasks WHERE conversation_id != \'\'')
            # WP-10 (SPEC §3.9.7-5): when tenants carries a role column, count
            # operator-owned tasks only; pre-v25 fixtures (no role column —
            # and no member can exist without it) keep the legacy SELECT.
            has_role_column = any(row[1] == 'role' for row in conn.execute(
                'PRAGMA table_info(tenants)').fetchall())
            if has_role_column:
                select += (" AND tenant_id IN (SELECT tenant_id FROM tenants "
                           "WHERE role = 'operator')")
            rows = conn.execute(select).fetchall()
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 — C4: unreadable ledger ⇒ evidence 0
        return []
    newest: Dict[str, Tuple[Optional[datetime], str, str, str]] = {}
    for conv_id, routed_to, text, updated_at, task_id in rows:
        if not isinstance(conv_id, str) or not conv_id:
            continue
        try:
            ts = datetime.fromisoformat(str(updated_at).replace('Z', '+00:00'))
        except (ValueError, TypeError):
            continue
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        if ts < cutoff or ts > now_utc:
            continue
        prev = newest.get(conv_id)
        if prev is None or ts >= prev[0]:
            newest[conv_id] = (ts, routed_to if isinstance(routed_to, str) else None,
                               text if isinstance(text, str) else '',
                               task_id if isinstance(task_id, str) else '')
    return [(cid, val[2]) for cid, val in sorted(newest.items())
            if val[1] == topic_key]


def bucket_operator_turns(archive_path: str, bucket_thread: int,
                          window_days: float, now_utc: datetime) -> List[dict]:
    """RQ7 bucket evidence: archive rows with role == 'user',
    thread_id == bucket thread (0 = the catch-all IS counted here, unlike
    census_turns), inside the window. census_turns' hygiene rules apply to
    timestamps; rows carry text when the archive recorded it."""
    if not os.path.exists(archive_path):
        return []
    cutoff = now_utc - timedelta(days=window_days)
    turns: List[dict] = []
    with open(archive_path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                turn = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(turn, dict) or turn.get('role') != 'user':
                continue
            thread_id = turn.get('thread_id')
            if thread_id != bucket_thread or isinstance(thread_id, bool) \
                    or not isinstance(thread_id, int):
                continue
            ts_raw = turn.get('timestamp')
            if not ts_raw or not isinstance(ts_raw, str) or ts_raw.startswith('1970-01-01'):
                continue
            try:
                ts = datetime.fromisoformat(ts_raw.replace('Z', '+00:00'))
            except ValueError:
                continue
            if ts.tzinfo is None:
                continue
            if ts < cutoff or ts > now_utc:
                continue
            turns.append({'ts': ts, 'message_id': turn.get('message_id'),
                          'text': turn.get('text') if isinstance(turn.get('text'), str) else ''})
    turns.sort(key=lambda t: (t['ts'], str(t['message_id'])))
    return turns


def read_area_proposed_events(pa_home: str, bucket_key: str, window_days: float,
                              now_utc: datetime) -> List[dict]:
    """Tolerant local reader twin of topic-events.ts (newest-last): the
    bucket key's `area_proposed` events inside the window. Missing/corrupt
    file = no events, never a failure (C12: the event is advisory)."""
    path = os.path.join(pa_home, 'topic-events', f'{bucket_key}.jsonl')
    if not os.path.exists(path):
        return []
    cutoff = now_utc - timedelta(days=window_days)
    events: List[dict] = []
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(ev, dict) or ev.get('kind') != 'area_proposed':
                    continue
                try:
                    ts = datetime.fromisoformat(str(ev.get('ts')).replace('Z', '+00:00'))
                except ValueError:
                    continue
                if ts.tzinfo is None:
                    ts = ts.replace(tzinfo=timezone.utc)
                if ts < cutoff or ts > now_utc:
                    continue
                events.append(ev)
    except OSError:
        return []
    return events


def brain_bytes(paths: Dict[str, str], topic_key: str) -> int:
    """os.path.getsize of the topic's BRAIN.md; absent = 0 (spec §4.7)."""
    try:
        return os.path.getsize(brain_path_for(paths, topic_key))
    except OSError:
        return 0


# derive_topic_name sync twin (C13): ported from route_task.py:753 — the
# three pinned copies stay untouched; this is the consolidation's own twin,
# edited only together with them. Constants are the route_task values.
TOPIC_NAME_SOURCE_MAX = 220
TOPIC_NAME_WORD_TARGET = 6
TOPIC_DESCRIPTION_MAX = 160
NAME_STOPWORDS = frozenset("""
a an the and or but if then else for of to in on at by with from about into over under after before
is are was were be been being am do does did done doing have has had having i we you he she it they
them me my mine our ours your yours their theirs his her hers its this that these those there here
can could will would shall should may might must please let us so as no not now just also very
really some any what when where which who whom whose why how um uh hmm er ah oh okay ok yeah yes
hey hi thanks thank want need know try make get give tell show help
""".split())


def derive_topic_name_twin(text: str, date_str: Optional[str] = None) -> str:
    """Verbatim port of route_task.derive_topic_name (see C13). Returns
    'New work <date>' when nothing survives filtering — callers MUST pass the
    result through validate_topic_name and refuse the decision otherwise."""
    words = re.sub(r'\s+', ' ', (text or '')[:TOPIC_NAME_SOURCE_MAX]).strip().split()
    picked: List[str] = []
    for word in words:
        cleaned = word.strip('.,!?;:\'"()[]{}…-—`*')
        if not cleaned or cleaned.lower() in NAME_STOPWORDS:
            continue
        if not re.search(r'[A-Za-z0-9]', cleaned):
            continue
        picked.append(cleaned)
        if len(picked) >= TOPIC_NAME_WORD_TARGET:
            break
    if not picked:
        return f'New work {date_str or datetime.now(timezone.utc).strftime("%Y-%m-%d")}'
    name = ' '.join(w[:1].upper() + w[1:] for w in picked)
    while len(name) > TOPIC_NAME_MAX and ' ' in name:
        name = name.rsplit(' ', 1)[0]
    return name[:TOPIC_NAME_MAX] if name else (
        f'New work {date_str or datetime.now(timezone.utc).strftime("%Y-%m-%d")}')


def name_from_tokens(tokens: List[str]) -> Optional[str]:
    """Deterministic Title-Case name from a cluster's core tokens (most
    frequent-first order decided by the caller), validated before use.
    None when no validation-passing name exists."""
    for count in (3, 2, 1):
        if len(tokens) < count:
            continue
        candidate = ' '.join(t[:1].upper() + t[1:] for t in tokens[:count])
        if validate_topic_name(candidate):
            return candidate
    return None


def _new_ref_id() -> str:
    return 's-' + os.urandom(6).hex()


def read_audit_rows(paths: Dict[str, str]) -> List[dict]:
    """All consolidation-audit.jsonl rows (tolerant: corrupt lines skipped)."""
    path = paths['consolidation_audit']
    if not os.path.exists(path):
        return []
    rows: List[dict] = []
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(row, dict):
                    rows.append(row)
    except OSError:
        return []
    return rows


def _row_ts(row: dict) -> Optional[datetime]:
    try:
        ts = datetime.fromisoformat(str(row.get('ts')).replace('Z', '+00:00'))
    except (ValueError, TypeError):
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts


STRUCTURAL_DECISIONS = frozenset({'add', 'split', 'merge', 'retire'})


def taxonomy_rows(paths: Dict[str, str]) -> List[dict]:
    """STRUCTURAL kind:'taxonomy' audit rows with parseable ts — the
    reversal guard, cooldown, immunity and cap-ordering readers all see ONLY
    these. kind:'migration' rows are INVISIBLE to every guard (spec §4.7
    guard 5), and so are NON-STRUCTURAL taxonomy rows (fold/hide/unhide/
    rename): a fold fires every run on a matched area, so a fold row in the
    cooldown reader would freeze every fold-active area out of splits and
    merges for as long as folds keep landing — and its tokens would hold the
    reversal guard's token arm open for 90 days. Undo-of rows carry the
    inverted structural kind, so operator undos still gate."""
    return [r for r in read_audit_rows(paths)
            if r.get('kind') == 'taxonomy'
            and r.get('decision') in STRUCTURAL_DECISIONS
            and _row_ts(r) is not None]


def taxonomy_audit_row(paths: Dict[str, str], now_utc: datetime, action: str,
                       decision: str, from_key: Optional[str],
                       to_key: Optional[str], tokens: Optional[Set[str]],
                       evidence: Optional[dict], reason: str,
                       immune_days: Optional[int] = None,
                       undo_days: Optional[int] = None,
                       lineage: Optional[dict] = None,
                       names: Optional[dict] = None) -> dict:
    """One phase-4 audit row (spec §4.7 schema; `names` is this file's
    additive field — undo replays the source name/description from it)."""
    row = {
        'ts': now_utc.isoformat(),
        'kind': 'taxonomy',
        'action': action,
        'decision': decision,
        'from': from_key,
        'to': to_key,
        'lineage': lineage,
        'tokens': sorted(tokens) if tokens else [],
        'evidence': evidence or {},
        'refId': _new_ref_id(),
        'immuneUntil': (now_utc + timedelta(days=immune_days)).isoformat()
                       if immune_days is not None else None,
        'undoableUntil': (now_utc + timedelta(days=undo_days)).isoformat()
                         if undo_days is not None else None,
        'reason': (reason or '')[:120],
    }
    if names:
        row['names'] = names
    append_audit_entry(paths, row)
    return row


def _row_touches(row: dict, key: str) -> bool:
    return key in (row.get('from'), row.get('to'))


def _numeric_sort_key(value: str) -> Tuple[int, int]:
    try:
        return (0, int(value))
    except ValueError:
        return (1, 0)


def _resolve_bucket(registry: Dict[str, Dict[str, dict]]
                    ) -> Tuple[Optional[str], int, str]:
    """(bucket_key, bucket_thread, bucket_name): the registry's kind:'bucket'
    entry, else thread 0 of the lowest chat id."""
    for chat_key in sorted(registry, key=_numeric_sort_key):
        threads = registry.get(chat_key)
        if not isinstance(threads, dict):
            continue
        for thread_str in sorted(threads, key=_numeric_sort_key):
            entry = threads.get(thread_str)
            if isinstance(entry, dict) and entry.get('kind') == 'bucket':
                return (f'{chat_key}_{thread_str}', int(thread_str),
                        str(entry.get('name') or 'Miscellaneous'))
    for chat_key in sorted(registry, key=_numeric_sort_key):
        threads = registry.get(chat_key)
        if isinstance(threads, dict) and '0' in threads:
            entry = threads.get('0')
            name = entry.get('name') if isinstance(entry, dict) else None
            return f'{chat_key}_0', 0, str(name) if name else 'Miscellaneous'
    return None, 0, 'Miscellaneous'


def area_id_of(chat: str, thread: str, entry) -> str:
    """Phase D (PLAN §2.9): the area a registry row realizes — its explicit
    area_id, else its seed_id, else its own '<chat>_<thread>' key. Twin of
    pa topic-registry.ts resolveAreaId."""
    if isinstance(entry, dict):
        for field in ('area_id', 'seed_id'):
            value = entry.get(field)
            if isinstance(value, str) and value.strip():
                return value
    return f'{chat}_{thread}'


def adopt_pwa_lane_areas(registry: Dict[str, Dict[str, dict]]) -> List[dict]:
    """Phase D (PLAN §2.9): per-name PWA lanes adopt an area identity. A
    chat-'0' row other than '0' (the inbox) that is a dict, not kind 'ops',
    not hidden and has no 'area_id', whose trimmed case-insensitive name equals
    the name of exactly ONE row on another chat (dict, not ops, not hidden),
    is stamped with that row's area identity (area_id_of). No match or an
    ambiguous match stamps nothing — the lane stays its own area. Mutates in
    place; returns one {'key', 'area_id', 'matched'} dict per stamp."""
    others: Dict[str, List[Tuple[str, str, dict]]] = {}
    for chat, threads in registry.items():
        if chat == '0' or not isinstance(threads, dict):
            continue
        for thread, entry in threads.items():
            if not isinstance(entry, dict) or entry.get('kind') == 'ops' or entry.get('hidden') is True:
                continue
            name = str(entry.get('name') or '').strip().lower()
            if name:
                others.setdefault(name, []).append((chat, thread, entry))
    stamped: List[dict] = []
    lanes = registry.get('0')
    if not isinstance(lanes, dict):
        return stamped
    for thread, entry in lanes.items():
        if thread == '0' or not isinstance(entry, dict):
            continue
        if entry.get('kind') == 'ops' or entry.get('hidden') is True or entry.get('area_id'):
            continue
        name = str(entry.get('name') or '').strip().lower()
        matches = others.get(name, []) if name else []
        if len(matches) != 1:
            continue
        m_chat, m_thread, m_entry = matches[0]
        area = area_id_of(m_chat, m_thread, m_entry)
        entry['area_id'] = area
        stamped.append({'key': f'0_{thread}', 'area_id': area, 'matched': f'{m_chat}_{m_thread}'})
    return stamped


def _standing_areas(registry: Dict[str, Dict[str, dict]],
                    include_hidden: bool = False,
                    include_bucket: bool = False) -> Dict[str, dict]:
    """Candidate standing areas for the matcher: ops and (unless
    `include_hidden`) hidden rows filtered — the C11 boundary: hidden filters
    CANDIDATE surfaces only; resolve paths are untouched."""
    areas: Dict[str, dict] = {}
    for chat_key, threads in registry.items():
        if not isinstance(threads, dict):
            continue
        for thread_str, entry in threads.items():
            if not isinstance(entry, dict):
                continue
            key = f'{chat_key}_{thread_str}'
            if entry.get('kind') == 'ops':
                continue
            if entry.get('hidden') is True and not include_hidden:
                continue
            if entry.get('kind') == 'bucket' and not include_bucket:
                continue
            areas[key] = entry
    return areas


def _registry_entry_name(registry: Dict[str, Dict[str, dict]], key: str) -> str:
    entry = _registry_entry(registry, key)
    return str(entry.get('name') or '') if isinstance(entry, dict) else ''


def append_filed_pointer(paths: Dict[str, str], area_key: str, area_name: str,
                         bucket_name: str, date_str: str, pointer: str) -> bool:
    """RQ3 fold postcondition: a ONE-LINE pointer under
    '## Filed from <bucket> (<date>)' in the AREA's brain (the
    append_absorbed_section precedent). Idempotent per pointer line."""
    content = read_brain(paths, area_key)
    heading = f'## Filed from {bucket_name} ({date_str})'
    line = f'- {pointer}'
    if content is not None and line in content:
        return True
    if content is None:
        content = f'# {area_name}'
    if heading in content:
        updated = content.replace(heading, heading + '\n' + line, 1)
    else:
        updated = content.rstrip('\n') + f'\n\n{heading}\n{line}\n'
    os.makedirs(os.path.dirname(brain_path_for(paths, area_key)),
                exist_ok=True)
    return write_atomically(updated, brain_path_for(paths, area_key))


# ── guards (spec §4.7, checked in order BEFORE any write) ────────────────────

def cooldown_refusal(rows: List[dict], keys: List[Optional[str]],
                     cooldown_days: float, now_utc: datetime) -> Optional[str]:
    """Guard 2: ≤ 1 structural decision per area per cooldown_days (per area
    KEY, both roles)."""
    for row in rows:
        ts = _row_ts(row)
        for key in keys:
            if key and _row_touches(row, key) and \
                    (now_utc - ts) < timedelta(days=cooldown_days):
                age = (now_utc - ts).total_seconds() / 86400
                return (f'cooldown: {key} was decided {age:.1f}d ago '
                        f'({row.get("action")} {row.get("refId")}); '
                        f'cooldown is {cooldown_days}d')
    return None


def immunity_refusal(rows: List[dict], keys: List[Optional[str]],
                     now_utc: datetime) -> Optional[str]:
    """Guard 3: an area inside a recorded immuneUntil window refuses
    add/split/merge/retire touching it. Immunity is the RECORDED field
    (add/split rows stamp it; merge rows carry undoableUntil instead) — this
    exact split is what lets T3's day-91+5 re-split reach the reversal
    guard."""
    for row in rows:
        raw = row.get('immuneUntil')
        if not raw:
            continue
        try:
            until = datetime.fromisoformat(str(raw).replace('Z', '+00:00'))
        except ValueError:
            continue
        if until.tzinfo is None:
            until = until.replace(tzinfo=timezone.utc)
        if until <= now_utc:
            continue
        for key in keys:
            if key and _row_touches(row, key):
                return (f'immunity: {key} is immune until {raw} '
                        f'(from {row.get("action")} {row.get("refId")})')
    return None


def reversal_refusal(rows: List[dict], dec_from: Optional[str],
                     dec_to: Optional[str], dec_tokens: Set[str],
                     guard_days: float, overlap: float, now_utc: datetime,
                     registry: Optional[Dict[str, Dict[str, dict]]] = None
                     ) -> Optional[str]:
    """Guard 4, the oscillation lock: a structural decision is REFUSED when
    it reverses a kind:'taxonomy' record younger than reversal_guard_days,
    keyed on (a) the lineage PAIR — {from, to} matching the prior record's
    parent/child keys in either direction — OR (b) token-set containment
    ≥ merge_overlap between the prior record's tokens and this decision's
    token set. NEVER on names (renames cannot evade; witness T4). Migration
    rows never reach this reader (guard 5)."""
    dec_pair = {k for k in (dec_from, dec_to) if k}
    for row in rows:
        ts = _row_ts(row)
        age_days = (now_utc - ts).total_seconds() / 86400
        if age_days >= guard_days:
            continue  # expired — the designed hysteresis (C6)
        prior_pair = {k for k in (row.get('from'), row.get('to')) if k}
        if prior_pair and dec_pair and prior_pair == dec_pair:
            return (f'reversal-guard: reverses {row.get("action")} '
                    f'{row.get("from")}->{row.get("to")} of {age_days:.0f}d ago '
                    f'(lineage pair {sorted(prior_pair)}, ref {row.get("refId")})')
        prior_tokens = {t for t in (row.get('tokens') or []) if isinstance(t, str)}
        if prior_tokens and dec_tokens:
            smaller, larger = (prior_tokens, dec_tokens) \
                if len(prior_tokens) <= len(dec_tokens) else (dec_tokens, prior_tokens)
            if token_containment(smaller, larger) >= overlap:
                return (f'reversal-guard: token overlap ≥ {overlap} with '
                        f'{row.get("action")} {row.get("refId")} of '
                        f'{age_days:.0f}d ago')
    return None


# ── cross-run cadence state (consecutive-run fingerprints) ───────────────────

def _taxonomy_state_path(paths: Dict[str, str]) -> str:
    return os.path.join(paths['pa_home'], TAXONOMY_STATE_FILE)


def load_taxonomy_state(paths: Dict[str, str]) -> Dict[str, dict]:
    path = _taxonomy_state_path(paths)
    try:
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data.get('observed', {}) if isinstance(data, dict) else {}
    except (OSError, ValueError, json.JSONDecodeError):
        return {}


def save_taxonomy_state(paths: Dict[str, str], observed: Dict[str, dict]) -> None:
    path = _taxonomy_state_path(paths)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        json.dump({'version': 1, 'observed': observed}, f, ensure_ascii=False)
        f.write('\n')
    os.replace(tmp, path)


def _cadence(fingerprint: str, kind: str, observed: Dict[str, dict]
             ) -> int:
    """How many consecutive runs this fingerprint has been seen; the caller
    counts the CURRENT run in (prev runs + 1)."""
    prev = observed.get(fingerprint)
    if isinstance(prev, dict) and prev.get('kind') == kind:
        return int(prev.get('runs', 0)) + 1
    return 1


def _greedy_clusters(items: List[dict], overlap: float) -> List[dict]:
    """Greedy token-set grouping (spec §4.7 add/split): chronological items;
    an item joins the first cluster whose token set overlaps it with
    containment(smaller set in larger set) ≥ merge_overlap; otherwise it
    opens a new cluster."""
    clusters: List[dict] = []
    for item in items:
        tokens = item['tokens']
        if not tokens:
            continue
        placed = False
        for cluster in clusters:
            a, b = cluster['tokens'], tokens
            smaller, larger = (a, b) if len(a) <= len(b) else (b, a)
            if token_containment(smaller, larger) >= overlap:
                cluster['tokens'] |= tokens
                cluster['items'].append(item)
                placed = True
                break
        if not placed:
            clusters.append({'tokens': set(tokens), 'items': [item]})
    return clusters


# ── the taxonomy pass (spec §4.7) ────────────────────────────────────────────

ACTION_FOR_KIND = {'add': 'area-added', 'split': 'area-split',
                   'merge': 'areas-merged', 'retire': 'area-retired'}


def _summarize(row: dict, dry_run: bool = False) -> dict:
    out = {'action': row.get('action'), 'decision': row.get('decision'),
           'from': row.get('from'), 'to': row.get('to'),
           'refId': row.get('refId')}
    if dry_run:
        out['dry_run'] = True
    return out


def _defer(result: dict, key: Optional[str], reason: str) -> None:
    result['deferred'].append({'key': key, 'reason': reason})


def _refuse(result: dict, keys: List[Optional[str]], reason: str) -> None:
    result['refused'].append({'keys': [k for k in keys if k], 'reason': reason})


# --- Dead-channel fold fence (verifier finding C1, 2026-11-17) ---------------
# C13-style sync twin of route_task.py's remap_dead_destination §1 lookup —
# pa/scripts must not import across into projects/voice-inbox/scripts (the
# validate_topic_name precedent). Twin consumers: route_task.remap_dead_destination
# and pa's voice-inbox-fallback.ts successorForDeadTopic — "edited only together"
# applies to the LOOKUP ORDER, pinned by the telegram-rehome wave SPEC §1
# (plans/2026-11-16-telegram-rehome-and-card-title-wave-SPEC.md §1): dead =
# outside chat '0' and (channel 'telegram' — explicit, or absent/unknown on a
# non-zero scope — or a truthy hidden); chat-'0' rows are never dead. Successor
# among chat-'0' non-hidden rows, in order (lane librarian wave SPEC §2.1,
# plans/2026-11-18-lane-librarian-SPEC.md): (0) the dead row's own merged_into;
# (a) area_id == <oldKey>; (b) lineage.parent == <oldKey> (newest splitAt
# wins); (c) case-insensitive same name. No match ⇒ None (route_task returns
# the key unchanged; the fold fence must SKIP instead).

_THREAD_KEY_INT_RE = re.compile(r'^\d+$')
_MERGED_INTO_RE = re.compile(r'^0_\d+$')


def _canonical_thread_key(chat_str: str, thread_str: str) -> Optional[str]:
    m = _THREAD_KEY_INT_RE.match(thread_str)
    return None if m is None else f'{chat_str}_{int(m.group(0))}'


def dead_channel_row(chat_str: str, entry: dict) -> bool:
    """§1 dead-row classification (fold-fence arm)."""
    if chat_str == '0':
        return False
    channel = entry.get('channel')
    if channel not in ('telegram', 'pwa'):
        channel = 'telegram'
    return channel == 'telegram' or bool(entry.get('hidden'))


def successor_for_dead_topic(registry: Dict[str, Dict[str, dict]],
                             dead_key: str
                             ) -> Optional[Tuple[str, dict]]:
    """§1 successor lookup — (live successor key, entry) or None. Arm order
    (lane librarian wave SPEC §2.1): (0) the dead row's own merged_into;
    (a) area_id; (b) lineage.parent (newest splitAt wins); (c) case-
    insensitive name."""
    chat_str, sep, thread_str = dead_key.rpartition('_')
    if not sep or not chat_str.lstrip('-').isdigit() or not thread_str.isdigit():
        return None
    if chat_str == '0':
        return None
    dead_entry = None
    dead_chat = registry.get(chat_str)
    if isinstance(dead_chat, dict):
        for stored_thread, value in dead_chat.items():
            if _canonical_thread_key(chat_str, stored_thread) != dead_key:
                continue
            if isinstance(value, dict):
                dead_entry = value
            elif isinstance(value, str) and value:
                dead_entry = {'name': value}
            break
    # Arm (0) merged-into (SPEC §2.1): a ^0_\d+$ str that is not the dead key
    # and names an EXISTING non-hidden chat-'0' row outranks the mechanical
    # arms; a missing, malformed, self-referencing or dead-targeting value
    # falls through to (a)/(b)/(c) — tolerant by construction, never raises.
    merged = (dead_entry.get('merged_into')
              if isinstance(dead_entry, dict) else None)
    if isinstance(merged, str) and merged != dead_key \
            and _MERGED_INTO_RE.match(merged):
        target = _registry_entry(registry, merged)
        if isinstance(target, dict) and not target.get('hidden'):
            return merged, target
    dead_name = (dead_entry.get('name')
                 if isinstance(dead_entry, dict) else None)
    chat0 = registry.get('0')
    if not isinstance(chat0, dict):
        return None
    lineage_key = None
    lineage_split = ''
    name_key = None
    name_entry = None
    for stored_thread, value in chat0.items():
        canonical = _canonical_thread_key('0', stored_thread)
        if canonical is None or not isinstance(value, dict):
            continue
        if value.get('hidden'):
            continue
        name = value.get('name')
        if not isinstance(name, str) or not name:
            continue
        if value.get('area_id') == dead_key:
            return canonical, value
        lineage = value.get('lineage')
        if isinstance(lineage, dict) and lineage.get('parent') == dead_key:
            split = lineage.get('splitAt')
            split = split if isinstance(split, str) else ''
            if lineage_key is None or split > lineage_split:
                lineage_key, lineage_split = canonical, split
            continue
        if (name_key is None and isinstance(dead_name, str) and dead_name
                and name.lower() == dead_name.lower()):
            name_key = canonical
            name_entry = value
    if lineage_key is not None:
        return lineage_key, _registry_entry(registry, lineage_key) or {}
    return (name_key, name_entry) if name_key is not None else None


def _fold_pass(paths: Dict[str, str], registry: Dict[str, Dict[str, dict]],
               cfg: dict, now_utc: datetime, result: dict, dry_run: bool,
               bucket_key: Optional[str], bucket_thread: int,
               bucket_name: str, turns: List[dict]) -> None:
    """fold — every run, never structural: bucket operator turns whose tokens
    contain a standing area's tokens (containment ≥ merge_overlap) file a
    one-line pointer into that area's brain (RQ3), un-hide a hidden matched
    area (never a hidden_areas-forced one), and audit 'topic-folded'. A
    §1-dead-channel match (dead_channel_row) is NEVER un-hidden nor folded
    into: the fold redirects to its live chat-'0' successor when one resolves
    (successor_for_dead_topic), else skips with an audit note
    'skipped-dead-channel-fold' (FENCE 1, 2026-11-17)."""
    if bucket_key is None:
        return
    areas = _standing_areas(registry, include_hidden=True, include_bucket=False)
    date_str = now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d')
    forced_hidden = {h for h in cfg['hidden_areas'] if not h.startswith('!')}
    for turn in turns:
        tokens = tokenize(turn['text'])
        if not tokens:
            continue
        hit = match_area(tokens, areas, cfg)
        if hit is None:
            continue
        area_key, entry = hit
        # FENCE 1: a dead-channel match redirects to its successor or skips —
        # never un-hides the dead row, never writes a pointer into it.
        if dead_channel_row(area_key.rpartition('_')[0], entry):
            redirected = successor_for_dead_topic(registry, area_key)
            if redirected is None:
                if dry_run:
                    _defer(result, area_key, 'skipped-dead-channel-fold')
                    continue
                row = taxonomy_audit_row(
                    paths, now_utc, 'skipped-dead-channel-fold', 'fold',
                    bucket_key, area_key, area_tokens(entry), {},
                    f'fold match on dead-channel row {area_key} skipped '
                    f'(no live chat-0 successor)')
                result['decisions'].append(_summarize(row))
                continue
            area_key, entry = redirected
        message_id = turn['message_id'] if turn['message_id'] is not None else 'turn'
        snippet = ' '.join(turn['text'].split())[:80] if turn['text'] else ''
        pointer = f'{message_id}: {snippet}' if snippet else f'{message_id}'
        if dry_run:
            result['decisions'].append({
                'action': 'topic-folded', 'decision': 'fold',
                'from': bucket_key, 'to': area_key, 'dry_run': True,
                'pointer': pointer})
            continue
        if not append_filed_pointer(paths, area_key,
                                    str(entry.get('name') or area_key),
                                    bucket_name, date_str, pointer):
            _refuse(result, [area_key], 'fold: area brain pointer write failed')
            continue
        # Un-hide a hidden matched area — unless hidden_areas forces it hidden.
        if entry.get('hidden') is True and \
                entry.get('seed_id') not in forced_hidden:
            def apply_unhide(fresh: Dict[str, Dict[str, dict]],
                             k=area_key) -> None:
                e = _registry_entry(fresh, k)
                if isinstance(e, dict):
                    e.pop('hidden', None)
            update_registry_locked(paths['topic_names'], apply_unhide)
            live = _registry_entry(registry, area_key)
            if isinstance(live, dict):
                live.pop('hidden', None)
            row = taxonomy_audit_row(paths, now_utc, 'area-unhidden', 'unhide',
                                     None, area_key, area_tokens(entry),
                                     {'via': 1},
                                     f'fold match on {area_key} un-hid the area')
            result['decisions'].append(_summarize(row))
        evidence = {'tokens': len(tokens)}
        message_id_raw = turn['message_id']
        if isinstance(message_id_raw, int):
            evidence['message_id'] = message_id_raw
        row = taxonomy_audit_row(paths, now_utc, 'topic-folded', 'fold',
                                 bucket_key, area_key, area_tokens(entry),
                                 evidence,
                                 f'bucket conversation tokens matched '
                                 f'{entry.get("name")}')
        result['decisions'].append(_summarize(row))


def _hide_pass(paths: Dict[str, str], registry: Dict[str, Dict[str, dict]],
               cfg: dict, now_utc: datetime, result: dict, dry_run: bool,
               traffic_lookup: Callable[[str, float], int]) -> None:
    """hide/unhide — every run, flag flip only: a seed area with zero
    conversations for hide_days since its seed-installed audit ts hides;
    hidden_areas '<seed_id>' forces hidden, '!<seed_id>' forces visible
    (overriding BOTH ways, OQ2)."""
    rows = read_audit_rows(paths)
    seed_ts_by_key: Dict[str, datetime] = {}
    for row in rows:
        if row.get('kind') == 'migration' and row.get('action') == 'seed-installed':
            ts = _row_ts(row)
            to_key = row.get('to')
            if ts and to_key and (to_key not in seed_ts_by_key or
                                  ts < seed_ts_by_key[to_key]):
                seed_ts_by_key[to_key] = ts
    forced_hidden = {h for h in cfg['hidden_areas'] if not h.startswith('!')}
    forced_visible = {h[1:] for h in cfg['hidden_areas'] if h.startswith('!')}
    for key, entry in sorted(_standing_areas(registry, include_hidden=True,
                                             include_bucket=False).items()):
        seed_id = entry.get('seed_id')
        if not seed_id:
            continue
        is_hidden = entry.get('hidden') is True
        if seed_id in forced_visible:
            if is_hidden and not dry_run:
                def apply_show(fresh: Dict[str, Dict[str, dict]],
                               k=key) -> None:
                    e = _registry_entry(fresh, k)
                    if isinstance(e, dict):
                        e.pop('hidden', None)
                update_registry_locked(paths['topic_names'], apply_show)
                live = _registry_entry(registry, key)
                if isinstance(live, dict):
                    live.pop('hidden', None)
                row = taxonomy_audit_row(paths, now_utc, 'area-unhidden',
                                         'unhide', None, key,
                                         area_tokens(entry), {},
                                         f'hidden_areas !{seed_id} forces visible')
                result['decisions'].append(_summarize(row))
            elif is_hidden:
                result['decisions'].append(
                    {'action': 'area-unhidden', 'decision': 'unhide',
                     'from': None, 'to': key, 'dry_run': True})
            continue
        if seed_id in forced_hidden:
            if not is_hidden and not dry_run:
                def apply_force_hide(fresh: Dict[str, Dict[str, dict]],
                                     k=key) -> None:
                    e = _registry_entry(fresh, k)
                    if isinstance(e, dict):
                        e['hidden'] = True
                update_registry_locked(paths['topic_names'], apply_force_hide)
                live = _registry_entry(registry, key)
                if isinstance(live, dict):
                    live['hidden'] = True
                row = taxonomy_audit_row(paths, now_utc, 'area-hidden',
                                         'hide', key, None,
                                         area_tokens(entry), {},
                                         f'hidden_areas {seed_id} forces hidden')
                result['decisions'].append(_summarize(row))
            elif not is_hidden:
                result['decisions'].append(
                    {'action': 'area-hidden', 'decision': 'hide',
                     'from': key, 'to': None, 'dry_run': True})
            continue
        if is_hidden:
            continue  # unhide happens via the fold pass
        seed_ts = seed_ts_by_key.get(key)
        if seed_ts is None:
            continue  # never seeded — no hide clock (RQ2)
        if (now_utc - seed_ts) < timedelta(days=cfg['hide_days']):
            continue
        if traffic_lookup(key, cfg['hide_days']) != 0:
            continue
        if dry_run:
            result['decisions'].append({'action': 'area-hidden',
                                        'decision': 'hide', 'from': key,
                                        'to': None, 'dry_run': True})
            continue

        def apply_auto_hide(fresh: Dict[str, Dict[str, dict]], k=key) -> None:
            e = _registry_entry(fresh, k)
            if isinstance(e, dict):
                e['hidden'] = True
        update_registry_locked(paths['topic_names'], apply_auto_hide)
        live = _registry_entry(registry, key)
        if isinstance(live, dict):
            live['hidden'] = True
        row = taxonomy_audit_row(paths, now_utc, 'area-hidden', 'hide', key,
                                 None, area_tokens(entry),
                                 {'quiet_days': int(cfg['hide_days'])},
                                 f'seed area quiet {cfg["hide_days"]}d since '
                                 'seed-installed')
        result['decisions'].append(_summarize(row))


def _rename_pass(paths: Dict[str, str], registry: Dict[str, Dict[str, dict]],
                 now_utc: datetime, result: dict, dry_run: bool) -> None:
    """rename — immediate, never semantic, never counted (outside the ≤3
    structural-decisions cap): a stored name that fails validate_topic_name
    derives a mechanical Title-Case fix (C13: the derive twin's output
    composed with the validator); seed entries whose name differs from the
    seed name only by case upgrade to canonical. O6 re-enable (lane librarian
    wave 2026-11-18, SPEC §2.3): chat-'0' rows rename in the REGISTRY only
    (no Bot API exists to mirror; undo via the audit row + merge
    --target-name, 7-day window); telegram-keyed rows keep the byte-identical
    WP-12 refusal."""
    for key, entry in sorted(_standing_areas(registry, include_hidden=True,
                                             include_bucket=True).items()):
        name = str(entry.get('name') or '')
        if not name:
            continue
        target_name: Optional[str] = None
        seed = SEED_BY_ID.get(entry.get('seed_id')) if entry.get('seed_id') else None
        if seed and name.lower() == seed['name'].lower() and name != seed['name']:
            target_name = seed['name']  # canonical-case upgrade
        elif not validate_topic_name(name):
            candidate = derive_topic_name_twin(
                name, now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d'))
            if validate_topic_name(candidate) and candidate != name:
                target_name = candidate
        if target_name is None:
            continue
        chat_key, _, thread_key = key.rpartition('_')
        owner = _existing_thread_for_name(registry, chat_key, target_name)
        if owner is not None and f'{chat_key}_{owner}' != key:
            _refuse(result, [key],
                    f'rename: {target_name!r} collides with {chat_key}_{owner}')
            continue
        if dry_run:
            result['decisions'].append({'action': 'area-renamed',
                                        'decision': 'rename', 'from': key,
                                        'to': key, 'dry_run': True,
                                        'name': target_name})
            continue
        if chat_key != '0':
            # WP-12 (2026-11-15), kept by the O6 re-enable: the editForumTopic
            # arm is retired with the bot tree — a telegram-keyed row REFUSES
            # loudly and keeps its frozen name (byte-identical string).
            _refuse(result, [key],
                    'rename refused: WP-12 retired the forum-topic rename arm '
                    '(the bot tree is gone); telegram-keyed registry rows are '
                    'frozen')
            continue
        # O6 re-enable (2026-11-18): a chat-'0' rename is a registry-only
        # mechanical edit — undo = this audit row + `merge --target-name`
        # (the registry rename is its own inverse); no separate undo command.
        def apply_rename(fresh: Dict[str, Dict[str, dict]], k=key,
                         new_name=target_name) -> None:
            e = _registry_entry(fresh, k)
            if isinstance(e, dict):
                e['name'] = new_name
            else:
                ck, _, tk = k.rpartition('_')
                fresh.setdefault(ck, {})[tk] = {'name': new_name}
        update_registry_locked(paths['topic_names'], apply_rename)
        live = _registry_entry(registry, key)
        if isinstance(live, dict):
            live['name'] = target_name
        row = taxonomy_audit_row(paths, now_utc, 'area-renamed', 'rename',
                                 key, None, area_tokens(entry) | tokenize(name),
                                 {}, f'mechanical rename to {target_name!r}',
                                 undo_days=7,
                                 names={'from': name, 'to': target_name})
        result['decisions'].append(_summarize(row))


def _structural_candidates(paths: Dict[str, str],
                           registry: Dict[str, Dict[str, dict]], cfg: dict,
                           now_utc: datetime, census: Dict[int, int],
                           turns: List[dict], bucket_key: Optional[str],
                           bucket_thread: int,
                           proposed_events: List[dict],
                           observed: Dict[str, dict],
                           convos_lookup: Callable[[str, float], List],
                           ) -> Tuple[List[dict], Dict[str, dict]]:
    """Pure candidate derivation for add/split/merge/retire. Returns
    (candidates, next_observed). Cadence: a candidate is eligible at
    runs ≥ 2; runs == 1 defers ('cadence-1-of-2')."""
    overlap = cfg['merge_overlap']
    candidates: List[dict] = []
    next_observed: Dict[str, dict] = {}
    date_str = now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d')

    def observe(fingerprint: str, kind: str) -> int:
        runs = _cadence(fingerprint, kind, observed)
        next_observed[fingerprint] = {'kind': kind, 'runs': runs,
                                      'last_seen': now_utc.isoformat()}
        return runs

    def blocked(kind: str, fingerprint: str, reason: str) -> None:
        runs = _cadence(fingerprint, kind, observed)
        next_observed.setdefault(fingerprint, {'kind': kind, 'runs': runs,
                                               'last_seen': now_utc.isoformat()})
        candidates.append({'kind': f'{kind}-blocked', 'fingerprint': fingerprint,
                           'runs': runs, 'touched': [], 'tokens': set(),
                           'evidence': {}, 'blocked_reason': reason})

    # ── add ──
    if bucket_key is not None:
        items: List[dict] = []
        for turn in turns:
            tokens = tokenize(turn['text'])
            if tokens:
                items.append({'tokens': tokens, 'text': turn['text'],
                              'id': str(turn['message_id'])})
        for ev in proposed_events:
            detail = str(ev.get('detail') or '')
            name_part = detail.split('|', 1)[0]
            tokens = tokenize(name_part)
            if tokens:
                items.append({'tokens': tokens, 'text': name_part,
                              'id': str(ev.get('ref') or ev.get('ts'))})
        areas = _standing_areas(registry, include_hidden=True,
                                include_bucket=False)
        for cluster in _greedy_clusters(items, overlap):
            if len(cluster['items']) < cfg['add_min_conversations']:
                continue
            covered = any(
                token_containment(area_tokens(entry), cluster['tokens']) >= overlap
                for entry in areas.values())
            if covered:
                continue  # an existing area already covers the cluster — fold territory
            core = sorted(cluster['tokens'])
            fingerprint = 'add:' + ' '.join(core)
            name = derive_topic_name_twin(
                ' '.join(item['text'] for item in cluster['items'][:20]),
                date_str)
            if not validate_topic_name(name):
                by_frequency = sorted(
                    ((t, sum(t in i['tokens'] for i in cluster['items']))
                     for t in cluster['tokens']),
                    key=lambda pair: (-pair[1], pair[0]))
                name = name_from_tokens([t for t, _ in by_frequency])
            if not validate_topic_name(name or ''):
                blocked('add', fingerprint, 'no-valid-name')
                continue
            runs = observe(fingerprint, 'add')
            if runs < 2:
                continue
            description = re.sub(
                r'\s+', ' ',
                ' '.join(item['text'] for item in cluster['items'][:20])
            ).strip()[:TOPIC_DESCRIPTION_MAX]
            candidates.append({
                'kind': 'add', 'fingerprint': fingerprint, 'runs': runs,
                'touched': [], 'tokens': set(core),
                'evidence': {'conversations': len(cluster['items']),
                             'window_days': int(cfg['add_window_days']),
                             'runs': runs},
                'apply': {'name': name, 'description': description,
                          'tokens': core}})

    # ── split ──
    for key, entry in sorted(_standing_areas(registry).items()):
        if key.rpartition('_')[2] == '0':
            continue  # thread 0 is the general catch-all — never structural
        b_bytes = brain_bytes(paths, key)
        convos = convos_lookup(key, cfg['split_traffic_days'])
        if b_bytes < cfg['split_min_brain_bytes'] and len(convos) < SPLIT_TRAFFIC_MIN:
            continue
        items = [{'tokens': tokenize(text), 'text': text, 'id': cid}
                 for cid, text in convos]
        clusters = _greedy_clusters(items, overlap)
        qualifying = [c for c in clusters
                      if len(c['items']) >= cfg['split_min_conversations']]
        if len(qualifying) < 2:
            continue
        qualifying.sort(key=lambda c: (-len(c['items']),
                                       ' '.join(sorted(c['tokens']))))
        separable = True
        for i in range(len(qualifying)):
            for j in range(i + 1, len(qualifying)):
                a, b = qualifying[i]['tokens'], qualifying[j]['tokens']
                smaller, larger = (a, b) if len(a) <= len(b) else (b, a)
                if token_containment(smaller, larger) >= 0.2:
                    separable = False
        if not separable:
            continue
        child = qualifying[0]
        child_tokens = sorted(child['tokens'])
        fingerprint = f'split:{key}:' + ' '.join(child_tokens)
        name = derive_topic_name_twin(
            ' '.join(item['text'] for item in child['items'][:20]), date_str)
        if not validate_topic_name(name):
            name = name_from_tokens(child_tokens)
        if not validate_topic_name(name or ''):
            blocked('split', fingerprint, 'no-valid-name')
            continue
        runs = observe(fingerprint, 'split')
        if runs < 2:
            continue
        candidates.append({
            'kind': 'split', 'fingerprint': fingerprint, 'runs': runs,
            'touched': [key], 'tokens': set(child_tokens),
            'evidence': {'brain_bytes': b_bytes, 'traffic': len(convos),
                         'clusters': len(qualifying), 'runs': runs},
            'apply': {'parent': key, 'name': name,
                      'description': re.sub(
                          r'\s+', ' ',
                          ' '.join(item['text'] for item in child['items'][:20])
                      ).strip()[:TOPIC_DESCRIPTION_MAX],
                      'tokens': child_tokens}})

    # ── merge (areas): the INVERSE of split — two areas' conversation sets
    # inseparable (containment ≥ merge_overlap) AND the smaller < 3 turns/24 h
    for area_items in [sorted((k, e) for k, e in
                              _standing_areas(registry).items()
                              if k.rpartition('_')[2] != '0')]:
        conv_union: Dict[str, Set[str]] = {}
        for key, _entry in area_items:
            union: Set[str] = set()
            for _cid, text in convos_lookup(key, MERGE_WINDOW_DAYS):
                union |= tokenize(text)
            conv_union[key] = union
        for i, (a_key, a_entry) in enumerate(area_items):
            for b_key, b_entry in area_items[i + 1:]:
                a_tokens = conv_union.get(a_key, set())
                b_tokens = conv_union.get(b_key, set())
                if not a_tokens or not b_tokens:
                    continue
                smaller, larger = (a_tokens, b_tokens) if len(a_tokens) <= len(b_tokens) \
                    else (b_tokens, a_tokens)
                if token_containment(smaller, larger) < overlap:
                    continue
                a_turns = census.get(int(a_key.rpartition('_')[2]), 0)
                b_turns = census.get(int(b_key.rpartition('_')[2]), 0)
                source_key, target_key = (a_key, b_key) if a_turns <= b_turns \
                    else (b_key, a_key)
                smaller_turns = min(a_turns, b_turns)
                if smaller_turns >= MIN_TURNS:
                    continue  # merge evidence: the smaller must be < 3 turns/24 h
                fingerprint = 'merge:' + '<>'.join(sorted((a_key, b_key)))
                runs = observe(fingerprint, 'merge')
                if runs < 2:
                    continue
                candidates.append({
                    'kind': 'merge', 'fingerprint': fingerprint,
                    'runs': runs, 'touched': [a_key, b_key],
                    'tokens': area_tokens(_registry_entry(registry, source_key)
                                          or {}),
                    'evidence': {'runs': runs,
                                 'smaller_turns_24h': smaller_turns},
                    'apply': {'source': source_key, 'target': target_key}})

    # ── retire (non-seed areas; seed areas HIDE instead — the hide pass) ──
    for key, entry in sorted(_standing_areas(registry).items()):
        if entry.get('seed_id') or entry.get('kind') == 'bucket':
            continue
        if key.rpartition('_')[2] == '0':
            continue  # thread 0 is the general catch-all — never structural
        if convos_lookup(key, cfg['retire_days']):
            continue
        try:
            age_days = (now_utc.timestamp() -
                        os.path.getmtime(brain_path_for(paths, key))) / 86400
        except OSError:
            age_days = float('inf')  # no brain: nothing changed, ever
        if age_days < cfg['retire_days']:
            continue
        fingerprint = f'retire:{key}'
        runs = observe(fingerprint, 'retire')
        if runs < 2:
            continue
        brain_age = (10 ** 6 if age_days == float('inf')
                     else int(age_days))
        candidates.append({
            'kind': 'retire', 'fingerprint': fingerprint, 'runs': runs,
            'touched': [key],
            'tokens': set(),  # empty: the reversal token arm stays silent (T7)
            'evidence': {'quiet_days': int(cfg['retire_days']),
                         'brain_age_days': brain_age,
                         'runs': runs},
            'apply': {'key': key,
                      'name': str(entry.get('name') or ''),
                      'description': str(entry.get('description') or '')}})
    return candidates, next_observed


def _apply_structural(candidate: dict, paths: Dict[str, str],
                      registry: Dict[str, Dict[str, dict]], cfg: dict,
                      now_utc: datetime, result: dict, dry_run: bool,
                      rows: List[dict]) -> bool:
    """Guards in order (the cap is the caller's), then the write.
    Returns True when a decision landed (or would, in dry-run)."""
    kind = candidate['kind']
    touched = candidate['touched']
    tokens = candidate['tokens']
    evidence = candidate['evidence']
    apply_info = candidate.get('apply') or {}
    refusal = cooldown_refusal(rows, touched, cfg['cooldown_days'], now_utc)
    if refusal is None:
        refusal = immunity_refusal(rows, touched, now_utc)
    if refusal is None and kind == 'merge':
        source_entry = _registry_entry(registry, apply_info.get('source', '')) or {}
        if source_entry.get('seed_id'):
            refusal = (f'seed-areas-never-a-source: {apply_info["source"]} '
                       f'carries seed_id {source_entry.get("seed_id")}')
    if refusal is None:
        dec_from = (apply_info.get('source') if kind == 'merge' else
                    apply_info.get('parent') if kind == 'split' else
                    (touched[0] if kind == 'retire' else None))
        dec_to = apply_info.get('target') if kind == 'merge' else None
        refusal = reversal_refusal(rows, dec_from, dec_to, tokens,
                                   cfg['reversal_guard_days'],
                                   cfg['merge_overlap'], now_utc)
    if refusal is not None:
        _refuse(result, touched, refusal)
        return False
    if dry_run:
        result['decisions'].append({
            'action': ACTION_FOR_KIND[kind], 'decision': kind,
            'from': touched[0] if touched else None, 'to': None,
            'dry_run': True, 'evidence': evidence})
        return True

    merged_date = now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d')
    if kind == 'add':
        # Collision pre-check BEFORE the mint (chat '0' is the pwa lane chat).
        if _existing_thread_for_name(registry, '0',
                                     apply_info['name']) is not None:
            _refuse(result, touched,
                    f'add: name collision in the target chat '
                    f'({apply_info["name"]!r} already exists)')
            return False
        # mint OUTSIDE the registry lock (the TS spine takes it).
        try:
            mint_status, new_key = mint_pwa_lane(
                apply_info['name'], apply_info['description'], paths['pa_home'])
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as exc:
            _refuse(result, touched, f'add: mint failed ({exc})')
            return False
        if mint_status == 'reused':
            _refuse(result, touched,
                    f'add: name collision in the target chat '
                    f'({apply_info["name"]!r} already exists)')
            return False
        chat_key, _, thread_id = new_key.rpartition('_')
        extra = {'kind': 'standing', 'tokens': apply_info['tokens']}

        def apply_add(fresh: Dict[str, Dict[str, dict]], k=new_key,
                      x=extra) -> None:
            row_entry = _registry_entry(fresh, k)
            if row_entry is None:
                raise ValueError(f'minted row {k} missing from the registry')
            row_entry.update(x)
        try:
            update_registry_locked(paths['topic_names'], apply_add)
        except (OSError, ValueError, RuntimeError,
                json.JSONDecodeError) as exc:
            _refuse(result, touched, f'add: registry write refused ({exc})')
            return False
        entry = {'name': apply_info['name'],
                 'description': apply_info['description'],
                 'channel': 'pwa', 'kind': 'standing',
                 'tokens': apply_info['tokens']}
        registry.setdefault(chat_key, {})[str(thread_id)] = entry
        row = taxonomy_audit_row(paths, now_utc, 'area-added', 'add', None,
                                 new_key, set(apply_info['tokens']), evidence,
                                 f'minted {apply_info["name"]!r} from bucket '
                                 'cluster',
                                 immune_days=int(cfg['immunity_days']),
                                 names={'from': None, 'to': apply_info['name']})
        result['decisions'].append(_summarize(row))
        return True
    if kind == 'split':
        parent_key = apply_info['parent']
        # mint OUTSIDE the registry lock (the TS spine takes it).
        try:
            _mint_status, child_key = mint_pwa_lane(
                apply_info['name'], apply_info['description'], paths['pa_home'])
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as exc:
            _refuse(result, touched, f'split: mint failed ({exc})')
            return False
        chat_key, _, thread_id = child_key.rpartition('_')
        lineage = {'parent': parent_key, 'splitAt': now_utc.isoformat()}
        extra = {'kind': 'standing', 'tokens': apply_info['tokens'],
                 'lineage': lineage}

        def apply_child(fresh: Dict[str, Dict[str, dict]], k=child_key,
                        x=extra) -> None:
            row_entry = _registry_entry(fresh, k)
            if row_entry is None:
                raise ValueError(f'minted row {k} missing from the registry')
            row_entry.update(x)
        try:
            update_registry_locked(paths['topic_names'], apply_child)
        except (OSError, ValueError, RuntimeError,
                json.JSONDecodeError) as exc:
            _refuse(result, touched, f'split: registry write refused ({exc})')
            return False
        entry = {'name': apply_info['name'],
                 'description': apply_info['description'],
                 'channel': 'pwa', 'kind': 'standing',
                 'tokens': apply_info['tokens'],
                 'lineage': lineage}
        registry.setdefault(chat_key, {})[str(thread_id)] = entry
        parent_entry = _registry_entry(registry, parent_key) or {}
        row = taxonomy_audit_row(
            paths, now_utc, 'area-split', 'split', parent_key, child_key,
            set(apply_info['tokens']), evidence,
            f'split child {apply_info["name"]!r} from {parent_key}',
            immune_days=int(cfg['immunity_days']),
            lineage={'parent': parent_key, 'splitAt': now_utc.isoformat()},
            names={'from': str(parent_entry.get('name') or ''),
                   'to': apply_info['name']})
        result['decisions'].append(_summarize(row))
        return True
    if kind == 'merge':
        source_key, target_key = apply_info['source'], apply_info['target']
        source_entry = _registry_entry(registry, source_key) or {}
        target_entry = _registry_entry(registry, target_key) or {}
        merge = {'source': source_key, 'target': target_key,
                 'source_name': str(source_entry.get('name') or ''),
                 'source_turns': census_turns(paths['conversation_history'],
                                              now_utc,
                                              WINDOW_HOURS).get(
                     int(source_key.rpartition('_')[2]), 0),
                 'target_name': str(target_entry.get('name') or '')}
        outcome = merge_topic(merge, registry, paths['topic_names'], paths,
                              merged_date, now_utc)
        if not outcome['ok']:
            _refuse(result, touched, f'merge: {outcome.get("error")}')
            return False
        row = taxonomy_audit_row(
            paths, now_utc, 'areas-merged', 'merge', source_key, target_key,
            tokens, evidence, f'{source_key} merged into {target_key}',
            undo_days=7,
            names={'from': str(source_entry.get('name') or ''),
                   'description': str(source_entry.get('description') or ''),
                   'to': str(target_entry.get('name') or '')})
        result['decisions'].append(_summarize(row))
        return True
    if kind == 'retire':
        key = apply_info['key']
        # Guard: refuse retire if the topic has live records (no target to re-home to)
        live = has_active_records(key, paths)
        if live:
            _refuse(result, [key], f'retire: live records ({live})')
            return False
        chat_key, _, thread_key = key.rpartition('_')

        def apply_retire(fresh: Dict[str, Dict[str, dict]], ck=chat_key,
                         tk=thread_key) -> None:
            chat = fresh.get(ck)
            if isinstance(chat, dict):
                chat.pop(tk, None)
        try:
            update_registry_locked(paths['topic_names'], apply_retire)
        except (OSError, ValueError, RuntimeError,
                json.JSONDecodeError) as exc:
            _refuse(result, touched, f'retire: registry write refused ({exc})')
            return False
        registry.get(chat_key, {}).pop(thread_key, None)
        row = taxonomy_audit_row(paths, now_utc, 'area-retired', 'retire',
                                 key, None, set(), evidence,
                                 f'quiet {cfg["retire_days"]}d, brain '
                                 'unchanged; brain + INDEX stay',
                                 undo_days=7,
                                 names={'from': apply_info['name'],
                                        'description':
                                            apply_info['description']})
        result['decisions'].append(_summarize(row))
        return True
    return False


def run_taxonomy_pass(paths: Dict[str, str],
                      registry: Dict[str, Dict[str, dict]], cfg: dict,
                      now_utc: datetime, dry_run: bool,
                      census: Optional[Dict[int, int]] = None) -> dict:
    """One taxonomy pass (spec §4.7): folds → hide/unhide → renames → the
    structural pass (cap → cooldown → immunity → reversal) and returns
    {decisions, refused, deferred}. Cross-run cadence state advances ONLY on
    a real (non-dry) run. Guards read kind:'taxonomy' rows ONLY — migration
    rows are invisible (guard 5)."""
    result: dict = {'decisions': [], 'refused': [], 'deferred': []}
    census = census if census is not None else {}
    bucket_key, bucket_thread, bucket_name = _resolve_bucket(registry)
    window_days = cfg['add_window_days']
    turns = bucket_operator_turns(paths['conversation_history'],
                                  bucket_thread, window_days, now_utc)
    proposed = (read_area_proposed_events(paths['pa_home'], bucket_key,
                                          window_days, now_utc)
                if bucket_key else [])

    def convos_lookup(key: str, days: float) -> list:
        return ledger_area_conversations(paths['pa_home'], key, days, now_utc)

    _fold_pass(paths, registry, cfg, now_utc, result, dry_run,
               bucket_key, bucket_thread, bucket_name, turns)
    _hide_pass(paths, registry, cfg, now_utc, result, dry_run,
               lambda key, days: len(convos_lookup(key, days)))
    _rename_pass(paths, registry, now_utc, result, dry_run)

    observed = load_taxonomy_state(paths)
    candidates, next_observed = _structural_candidates(
        paths, registry, cfg, now_utc, census, turns, bucket_key,
        bucket_thread, proposed, observed, convos_lookup)
    if not dry_run:
        save_taxonomy_state(paths, next_observed)

    eligible = [c for c in candidates if c['kind'] in ACTION_FOR_KIND]
    for candidate in candidates:
        if candidate['kind'] not in ACTION_FOR_KIND:
            _refuse(result, candidate['touched'],
                    f'{candidate["kind"]}: {candidate["blocked_reason"]}')
    rows = taxonomy_rows(paths)
    last_decided: Dict[str, datetime] = {}
    for row in rows:
        ts = _row_ts(row)
        for key in (row.get('from'), row.get('to')):
            if key and ts and (key not in last_decided or
                               ts > last_decided[key]):
                last_decided[key] = ts
    # Guard 1, the cap: structural candidates least-recently-decided-first;
    # a deferral is a queue position, never a refusal (T6).
    eligible.sort(key=lambda c: (last_decided.get(c['touched'][0], AWARE_MIN)
                                 if c['touched'] else AWARE_MIN,
                                 ['add', 'split', 'merge', 'retire'].index(c['kind']),
                                 c['fingerprint']))
    applied = 0
    for candidate in eligible:
        if applied >= cfg['max_decisions_per_run']:
            _defer(result,
                   candidate['touched'][0] if candidate['touched'] else None,
                   f'cap: {candidate["kind"]} deferred '
                   f'({candidate["fingerprint"]})')
            continue
        if _apply_structural(candidate, paths, registry, cfg, now_utc,
                             result, dry_run, rows):
            applied += 1
    return result


def cmd_taxonomy(args: argparse.Namespace) -> int:
    """`taxonomy` subcommand (spec §4.7): the pass alone, dry-run default,
    --yes applies; --undo <refId> performs the pinned inverse (RQ5)."""
    pa_home = resolve_pa_home()
    paths = resolve_paths(pa_home)
    if args.undo:
        return taxonomy_undo(paths, args.undo)
    try:
        registry = operator_view(load_registry(paths['topic_names']))
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f'ABORT: cannot read topic-names registry ({e})', file=sys.stderr)
        return 1
    now_utc = datetime.now(timezone.utc)
    cfg = read_topics_config(pa_home)
    census = census_turns(paths['conversation_history'], now_utc, WINDOW_HOURS)
    result = run_taxonomy_pass(paths, registry, cfg, now_utc,
                               dry_run=not args.yes, census=census)
    print('TOPIC_TAXONOMY_RESULT: ' + json.dumps(result, ensure_ascii=False))
    return 0


def taxonomy_undo(paths: Dict[str, str], ref_id: str) -> int:
    """RQ5 taxonomy undo: the inverse of the decision carrying `refId` —
    un-merge = re-register, un-split = merge the child back, un-add = retire,
    un-hide = show. Operator-initiated: exempt from the reversal guard; the
    undo-of row itself carries the pair + tokens, granting both sides the
    90-day window."""
    target = None
    for row in read_audit_rows(paths):
        if row.get('kind') == 'taxonomy' and row.get('refId') == ref_id:
            target = row  # newest match wins (rows are append-ordered)
    if target is None:
        print(f'ERROR: no taxonomy audit row with refId {ref_id}',
              file=sys.stderr)
        return 1
    now_utc = datetime.now(timezone.utc)
    decision = target.get('decision')
    try:
        registry = operator_view(load_registry(paths['topic_names']))
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f'ABORT: cannot read topic-names registry ({e})', file=sys.stderr)
        return 1

    def undo_row(action_decision: str, from_key, to_key, reason: str) -> None:
        taxonomy_audit_row(paths, now_utc, 'undo-of', action_decision,
                           from_key, to_key, set(target.get('tokens') or []),
                           {}, reason, immune_days=90)

    if decision == 'merge':
        from_key = str(target.get('from'))
        names = target.get('names') or {}
        chat_key, _, thread_key = from_key.rpartition('_')

        def re_register(fresh: Dict[str, Dict[str, dict]], ck=chat_key,
                        tk=thread_key) -> None:
            fresh.setdefault(ck, {})[tk] = {
                'name': names.get('from') or f'Restored {tk}',
                'description': names.get('description') or '',
                'channel': 'telegram'}
        update_registry_locked(paths['topic_names'], re_register)
        undo_row('add', None, from_key,
                 f'undo of {ref_id}: un-merge re-registered')
        print(f'undo {ref_id}: re-registered {from_key}')
        return 0
    if decision == 'split':
        child_key, parent_key = str(target.get('to')), str(target.get('from'))
        census = census_turns(paths['conversation_history'], now_utc,
                              WINDOW_HOURS)
        merge = {'source': child_key, 'target': parent_key,
                 'source_name': _registry_entry_name(registry, child_key),
                 'source_turns': census.get(
                     int(child_key.rpartition('_')[2]), 0),
                 'target_name': _registry_entry_name(registry, parent_key)}
        outcome = merge_topic(merge, registry, paths['topic_names'], paths,
                              now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d'),
                              now_utc)
        if not outcome['ok']:
            print(f'ERROR: un-split failed: {outcome.get("error")}',
                  file=sys.stderr)
            return 1
        undo_row('merge', child_key, parent_key,
                 f'undo of {ref_id}: un-split merged the child back')
        print(f'undo {ref_id}: merged child {child_key} back into {parent_key}')
        return 0
    if decision == 'add':
        added_key = str(target.get('to'))
        chat_key, _, thread_key = added_key.rpartition('_')

        def remove_added(fresh: Dict[str, Dict[str, dict]], ck=chat_key,
                         tk=thread_key) -> None:
            chat = fresh.get(ck)
            if isinstance(chat, dict):
                chat.pop(tk, None)
        update_registry_locked(paths['topic_names'], remove_added)
        undo_row('retire', added_key, None,
                 f'undo of {ref_id}: un-add retired the minted area')
        print(f'undo {ref_id}: retired minted area {added_key}')
        return 0
    if decision == 'hide':
        hidden_key = str(target.get('from'))

        def show_again(fresh: Dict[str, Dict[str, dict]],
                       k=hidden_key) -> None:
            e = _registry_entry(fresh, k)
            if isinstance(e, dict):
                e.pop('hidden', None)
        update_registry_locked(paths['topic_names'], show_again)
        undo_row('unhide', None, hidden_key, f'undo of {ref_id}: un-hid')
        print(f'undo {ref_id}: un-hid {hidden_key}')
        return 0
    print(f'ERROR: decision {decision!r} has no pinned inverse '
          '(un-merge, un-split, un-add, un-hide only)', file=sys.stderr)
    return 1


# ── migrate (spec §4.8) ──────────────────────────────────────────────────────

MIGRATE_FOLDS_PER_NIGHT = 5


def _load_manifest(path: str) -> dict:
    try:
        with open(path, 'r', encoding='utf-8') as f:
            manifest = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        raise ValueError(f'cannot read manifest {path}: {e}')
    if not isinstance(manifest, dict):
        raise ValueError('manifest is not an object')
    if manifest.get('version') != 1:
        raise ValueError('manifest version must be 1')
    if not isinstance(manifest.get('chat_id'), str):
        raise ValueError('manifest chat_id missing')
    if not isinstance(manifest.get('folds'), list):
        raise ValueError('manifest folds missing')
    for fold in manifest['folds']:
        if not isinstance(fold, dict) or 'from_key' not in fold or \
                'into' not in fold or 'night' not in fold:
            raise ValueError(f'malformed fold row: {fold!r}')
    return manifest


def _normalize_key(manifest: dict, from_key: str) -> str:
    """Manifest from_keys may carry the chat prefix or start at the thread
    ('_236' in the spec table's shorthand); normalize to a full topic key."""
    if TOPIC_KEY_PATTERN.match(from_key):
        return from_key
    chat = manifest['chat_id']
    return f'{chat}{from_key if from_key.startswith("_") else "_" + from_key}'


def _fold_target_key(manifest: dict, registry: Dict[str, Dict[str, dict]],
                     into: str) -> Optional[str]:
    if into == 'bucket':
        return manifest.get('bucket_key')
    # Seed rows minted through the pwa spine live under chat '0'; promoted
    # legacy rows stay in the manifest chat - search both.
    for chat_key in (manifest['chat_id'], '0'):
        for thread_str, entry in registry.get(chat_key, {}).items():
            if isinstance(entry, dict) and entry.get('seed_id') == into:
                return f'{chat_key}_{thread_str}'
    return None


def _seed_installed(paths: Dict[str, str]) -> bool:
    return any(row.get('kind') == 'migration' and
               row.get('action') == 'seed-installed'
               for row in read_audit_rows(paths))


def _night_applied(manifest: dict, registry: Dict[str, Dict[str, dict]],
                   night: int) -> bool:
    """A fold night is applied when NONE of its sources are still
    registered (merge_topic removes folded sources)."""
    rows = [f for f in manifest['folds'] if int(f.get('night', -1)) == night]
    if not rows:
        return True
    return all(_registry_entry(registry,
                               _normalize_key(manifest, str(f['from_key'])))
               is None for f in rows)


def cmd_migrate(args: argparse.Namespace) -> int:
    """`migrate` subcommand (spec §4.8): seed night 0 (mints/stamps the seed,
    ops stamps, bucket rename — ONE lock section, RQ6), then fold nights of
    ≤ 5 merges, exempt from the caps/cooldown/reversal guard, each audited
    kind:'migration' and undoable 7 days. Dry-run default."""
    pa_home = resolve_pa_home()
    paths = resolve_paths(pa_home)
    try:
        manifest = _load_manifest(args.manifest)
    except ValueError as e:
        print(f'ERROR: {e}', file=sys.stderr)
        return 1
    if args.undo:
        return migrate_undo(paths, _normalize_key(manifest, args.undo))
    dry = not args.yes
    try:
        registry = operator_view(load_registry(paths['topic_names']))
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f'ABORT: cannot read topic-names registry ({e}) — migration '
              'requires the full registry', file=sys.stderr)
        return 1
    now_utc = datetime.now(timezone.utc)
    seeded = _seed_installed(paths)
    if not seeded:
        if args.night is not None and args.night > 0:
            print('ERROR: seed night 0 has not been applied; run migrate '
                  'without --night (or with --night 0) first', file=sys.stderr)
            return 1
        return migrate_seed_night(manifest, paths, registry, now_utc, dry)
    if args.night == 0:
        print('seed night already applied (seed-installed rows present); '
              'nothing to do')
        return 0
    if args.night is None:
        pending = [n for n in sorted({int(f['night']) for f in manifest['folds']})
                   if not _night_applied(manifest, registry, n)]
        if not pending:
            print('TOPIC_MIGRATE_RESULT: all manifest nights applied')
            return 0
        return migrate_fold_night(manifest, pending[0], paths, registry,
                                  now_utc, dry)
    return migrate_fold_night(manifest, args.night, paths, registry, now_utc,
                              dry)


def migrate_seed_night(manifest: dict, paths: Dict[str, str],
                       registry: Dict[str, Dict[str, dict]],
                       now_utc: datetime, dry: bool) -> int:
    """Night 0: mint/stamp all seed rows + ops stamps + bucket rename in ONE
    lock section (RQ6), each audited kind:'migration' action:'seed-installed'
    (RQ2's hide clock). Promoted entries rename to the seed name (§4.8);
    API refusals are warn-and-continue (RQ4). Idempotent: stamped rows skip."""
    chat_key = manifest['chat_id']
    plans: List[dict] = []
    for seed in manifest.get('seed', []):
        seed_row = SEED_BY_ID.get(seed.get('seed_id'))
        if seed_row is None:
            print(f'ERROR: manifest seed_id {seed.get("seed_id")!r} is not in '
                  'the universal seed', file=sys.stderr)
            return 1
        reuse_key = seed.get('reuse_existing_key')
        entry = _registry_entry(registry, reuse_key) if reuse_key else None
        if reuse_key and isinstance(entry, dict):
            if entry.get('seed_id') == seed_row['seed_id']:
                continue  # already stamped — idempotent
            stored_name = str(entry.get('name') or '')
            plans.append({
                'type': 'promote', 'key': reuse_key, 'seed': seed_row,
                'rename_to': (seed_row['name'] if stored_name.lower() !=
                              seed_row['name'].lower() else None)})
        else:
            existing_by_name = _existing_thread_for_name(registry, chat_key,
                                                         seed_row['name'])
            if existing_by_name is not None:
                plans.append({'type': 'promote',
                              'key': f'{chat_key}_{existing_by_name}',
                              'seed': seed_row, 'rename_to': None})
            else:
                plans.append({'type': 'mint', 'seed': seed_row})
    stamp_plans = []
    for stamp in manifest.get('stamps', []):
        entry = _registry_entry(registry, stamp['key'])
        kind = stamp.get('kind', 'ops')
        if not isinstance(entry, dict) or entry.get('kind') != kind:
            stamp_plans.append({'key': stamp['key'], 'kind': kind})
    bucket_rename = manifest.get('bucket_rename') or {}
    bucket_plan = None
    if bucket_rename:
        entry = _registry_entry(registry, bucket_rename['key'])
        if isinstance(entry, dict) and entry.get('name') != bucket_rename['to']:
            bucket_plan = {'key': bucket_rename['key'],
                           'to': bucket_rename['to']}

    if dry:
        for plan in plans:
            if plan['type'] == 'mint':
                print(f"SEED MINT {plan['seed']['seed_id']} as "
                      f"'{plan['seed']['name']}' "
                      f"(rank {plan['seed']['rank']})")
            else:
                rename = (f" + rename to '{plan['rename_to']}'"
                          if plan.get('rename_to') else '')
                stored = _registry_entry_name(registry, plan['key'])
                print(f"SEED PROMOTE {plan['key']} ('{stored}') <- "
                      f"{plan['seed']['seed_id']}{rename}")
        for plan in stamp_plans:
            print(f"SEED STAMP {plan['key']} kind={plan['kind']}")
        if bucket_plan:
            print(f"SEED BUCKET-RENAME {bucket_plan['key']} to "
                  f"'{bucket_plan['to']}'")
        _print_fold_plan(manifest, registry)
        print('DRY-RUN: seed night plan ready (pass --yes to apply)')
        return 0

    # Mint work first (fail-soft per RQ4, OUTSIDE the lock: the TS spine takes
    # it), then ONE locked registry write.
    mint_failures = 0
    for plan in plans:
        if plan['type'] != 'mint':
            continue
        try:
            _mint_status, minted_key = mint_pwa_lane(
                plan['seed']['name'], plan['seed']['description'], paths['pa_home'])
            # 'reused' is success: seeding is idempotent, the row already exists.
            plan['key'] = minted_key
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as exc:
            mint_failures += 1
            plan['failed'] = True
            print(f'[WARN] seed mint {plan["seed"]["seed_id"]} failed: '
                  f'{exc}; skipping this row (re-run '
                  'night 0 to retry)', file=sys.stderr)

    applied: List[dict] = []

    def apply_seed(fresh: Dict[str, Dict[str, dict]]) -> None:
        for plan in plans:
            if plan.get('failed'):
                continue
            seed_row = plan['seed']
            if plan['type'] == 'mint':
                key = plan.get('key')
                if key is None:
                    continue
                ck, _, tk = key.rpartition('_')
                row_entry = fresh.setdefault(ck, {}).setdefault(tk, {})
                row_entry.setdefault('name', seed_row['name'])
                row_entry.setdefault('description', seed_row['description'])
                row_entry.setdefault('channel', 'pwa')
                row_entry['kind'] = 'standing'
                row_entry['seed_id'] = seed_row['seed_id']
                row_entry['tokens'] = list(seed_row['aliases'])
                applied.append(plan)
            else:
                entry = _registry_entry(fresh, plan['key'])
                if not isinstance(entry, dict):
                    continue
                entry['seed_id'] = seed_row['seed_id']
                entry['kind'] = 'standing'
                if plan.get('rename_to'):
                    entry['name'] = seed_row['name']
                applied.append(plan)
        for plan in stamp_plans:
            entry = _registry_entry(fresh, plan['key'])
            if isinstance(entry, dict):
                entry['kind'] = plan['kind']
                applied.append(plan)
        if bucket_plan:
            entry = _registry_entry(fresh, bucket_plan['key'])
            if isinstance(entry, dict):
                entry['name'] = bucket_plan['to']
                applied.append(bucket_plan)
    update_registry_locked(paths['topic_names'], apply_seed)

    fresh = _fresh_registry(paths)
    for plan in applied:
        key = plan.get('key')
        if key is None:
            continue
        live = _registry_entry(registry, key)
        fresh_entry = _registry_entry(fresh, key)
        if plan.get('type') == 'mint':
            ck, _, tk = key.rpartition('_')
            live = registry.get(ck, {}).get(tk)
        if isinstance(live, dict) and isinstance(fresh_entry, dict):
            live.clear()
            live.update(fresh_entry)
        elif isinstance(live, dict) and plan.get('type') == 'stamp':
            live['kind'] = plan['kind']
        elif isinstance(live, dict) and plan is bucket_plan:
            live['name'] = bucket_plan['to']
    for plan in plans:
        if plan.get('failed'):
            continue
        seed_row = plan['seed']
        append_audit_entry(paths, {
            'ts': now_utc.isoformat(), 'kind': 'migration',
            'action': 'seed-installed', 'decision': 'seed',
            'from': None, 'to': plan.get('key'), 'lineage': None,
            'tokens': list(seed_row['aliases']),
            'evidence': {'rank': seed_row['rank']},
            'refId': _new_ref_id(), 'immuneUntil': None,
            'undoableUntil': None,
            'reason': f'seed {seed_row["seed_id"]} installed '
                      f'({plan["type"]})'})
    for plan in stamp_plans:
        append_audit_entry(paths, {
            'ts': now_utc.isoformat(), 'kind': 'migration',
            'action': 'seed-installed', 'decision': 'seed',
            'from': None, 'to': plan['key'], 'lineage': None, 'tokens': [],
            'evidence': {}, 'refId': _new_ref_id(),
            'immuneUntil': None, 'undoableUntil': None,
            'reason': f'ops stamp kind={plan["kind"]}'})
    if bucket_plan:
        append_audit_entry(paths, {
            'ts': now_utc.isoformat(), 'kind': 'migration',
            'action': 'seed-installed', 'decision': 'seed',
            'from': None, 'to': bucket_plan['key'], 'lineage': None,
            'tokens': [], 'evidence': {}, 'refId': _new_ref_id(),
            'immuneUntil': None, 'undoableUntil': None,
            'reason': f'bucket renamed to {bucket_plan["to"]!r}'})
    print(f'TOPIC_MIGRATE_RESULT: night=0 seeded={len(applied)} '
          f'failed={mint_failures}')
    return 0 if mint_failures == 0 else 1


def _fresh_registry(paths: Dict[str, str]) -> Dict[str, Dict[str, dict]]:
    try:
        return operator_view(load_registry(paths['topic_names']))
    except (OSError, ValueError, json.JSONDecodeError):
        return {}


def _print_fold_plan(manifest: dict, registry: Dict[str, Dict[str, dict]]) -> None:
    for night in sorted({int(f['night']) for f in manifest['folds']}):
        rows = [f for f in manifest['folds'] if int(f['night']) == night]
        applied = _night_applied(manifest, registry, night)
        print(f'fold night {night} ({"applied" if applied else "pending"}):')
        for fold in rows:
            source = _normalize_key(manifest, str(fold['from_key']))
            target = _fold_target_key(manifest, registry, str(fold['into']))
            target_name = (_registry_entry_name(registry, str(target))
                           if target else '')
            if not target_name and str(fold['into']) in SEED_BY_ID:
                target_name = SEED_BY_ID[str(fold['into'])]['name']
            print(f"  MERGE {source} "
                  f"('{_registry_entry_name(registry, source)}') -> "
                  f"{target or fold['into']} ('{target_name or '?'}')")


def migrate_fold_night(manifest: dict, night: int, paths: Dict[str, str],
                       registry: Dict[str, Dict[str, dict]],
                       now_utc: datetime, dry: bool) -> int:
    """One fold night: ≤ 5 merges (the cap is enforced here whatever the
    manifest carries), each the normal merge_topic internals (fail-closed,
    registry removal last), audited kind:'migration' action:'migration-merged'
    with undoableUntil +7d. A source with live records or a folded-into stamp
    is SKIPPED and reported, never failed — the night is re-run. Under
    --dry-run the run NEVER mutates (registry/audit/brains byte-identical),
    prints the night's MERGE plan and ends in the DRY-RUN banner — the
    TOPIC_MIGRATE_RESULT apply-mode completion line is reserved for --yes
    runs, so a dry-run can never read as applied."""
    rows = [f for f in manifest['folds'] if int(f['night']) == night]
    if not rows:
        print(f'no fold rows for night {night}')
        return 0
    # The ≤5/night cap counts PENDING folds — sources already gone from the
    # registry are done (reported below), they never consume night slots.
    pending = [f for f in rows
               if _registry_entry(registry, _normalize_key(
                   manifest, str(f['from_key']))) is not None]
    if len(pending) > MIGRATE_FOLDS_PER_NIGHT:
        pending = pending[:MIGRATE_FOLDS_PER_NIGHT]
        print(f'night {night} carries more than {MIGRATE_FOLDS_PER_NIGHT} '
              f'pending folds; applying the first {MIGRATE_FOLDS_PER_NIGHT} '
              '(re-run for the rest)')
    rows = pending
    merged = failed = skipped = 0
    merged_date = now_utc.astimezone(LOCAL_TZ).strftime('%Y-%m-%d')
    census = census_turns(paths['conversation_history'], now_utc, WINDOW_HOURS)
    for fold in rows:
        source_key = _normalize_key(manifest, str(fold['from_key']))
        target_key = _fold_target_key(manifest, registry, str(fold['into']))
        source_entry = _registry_entry(registry, source_key)
        if source_entry is None:
            print(f'SKIP {source_key}: source not in the registry '
                  '(already applied)')
            skipped += 1
            continue
        if target_key is None:
            print(f'SKIP {source_key}: no {fold["into"]!r} target in the '
                  'registry')
            skipped += 1
            continue
        if folded_into_of(paths, source_key):
            print(f'SKIP {source_key}: already merged '
                  f'(folded-into={folded_into_of(paths, source_key)})')
            skipped += 1
            continue
        live = has_active_records(source_key, paths)
        if live:
            print(f'SKIP {source_key}: live records ({live}); the night is '
                  're-run to pick it up')
            skipped += 1
            continue
        if dry:
            print(f"MERGE {source_key} ('{source_entry.get('name', '')}') -> "
                  f"{target_key} "
                  f"('{_registry_entry_name(registry, target_key)}')")
            merged += 1  # planned
            continue
        merge = {'source': source_key, 'target': target_key,
                 'source_name': str(source_entry.get('name') or ''),
                 'source_turns': census.get(
                     int(source_key.rpartition('_')[2]), 0),
                 'target_name': _registry_entry_name(registry, target_key)}
        # A freshly-minted seed target has no brain dir yet (the fragment
        # path only ever merges into established targets) — create it so the
        # fail-closed brain write succeeds.
        os.makedirs(os.path.dirname(brain_path_for(paths, target_key)),
                    exist_ok=True)
        outcome = merge_topic(merge, registry, paths['topic_names'], paths,
                              merged_date, now_utc)
        if not outcome['ok']:
            print(f'FAILED {source_key}: {outcome.get("error")}')
            failed += 1
            continue
        append_audit_entry(paths, {
            'ts': now_utc.isoformat(), 'kind': 'migration',
            'action': 'migration-merged', 'decision': 'migration',
            'from': source_key, 'to': target_key, 'lineage': None,
            'tokens': [], 'evidence': {'night': int(night)},
            'refId': _new_ref_id(), 'immuneUntil': None,
            'undoableUntil': (now_utc + timedelta(days=7)).isoformat(),
            'reason': f'fold night {night}: {source_key} into {target_key}',
            'names': {'from': str(source_entry.get('name') or ''),
                      'description':
                          str(source_entry.get('description') or '')}})
        print(f"merged '{merge['source_name']}' ({source_key}) into "
              f"'{merge['target_name']}' ({target_key})")
        merged += 1
    if dry:
        # Spec §4.8: a fold-night dry-run ends in the DRY-RUN banner, never
        # the TOPIC_MIGRATE_RESULT apply-mode completion line — a dry run
        # printing "night=1 merged=5" is indistinguishable from an applied
        # night (the 2026-09-26 live incident: --dry-run reported as applied).
        print(f'DRY-RUN: night {night} plan ready (pass --yes to apply)')
        return 0
    print(f'TOPIC_MIGRATE_RESULT: night={night} merged={merged} '
          f'failed={failed} skipped={skipped}')
    return 1 if failed > 0 else 0


def migrate_undo(paths: Dict[str, str], source_key: str) -> int:
    """`migrate --undo <key>` (RQ5): re-register the source from its newest
    migration audit row (name + description replayed; kind:'standing', no
    seed stamps) while undoableUntil is in the future; the brain's absorbed
    section STAYS (undo restores ROUTING, not brain text)."""
    target = None
    for row in read_audit_rows(paths):
        if row.get('kind') == 'migration' and \
                row.get('action') == 'migration-merged' and \
                row.get('from') == source_key:
            target = row
    if target is None:
        print(f'ERROR: no migration-merged audit row for {source_key}',
              file=sys.stderr)
        return 1
    now_utc = datetime.now(timezone.utc)
    raw = target.get('undoableUntil')
    try:
        until = datetime.fromisoformat(str(raw).replace('Z', '+00:00'))
    except ValueError:
        print(f'ERROR: migration row for {source_key} carries no parseable '
              'undoableUntil', file=sys.stderr)
        return 1
    if until <= now_utc:
        print(f'ERROR: undo window for {source_key} expired at {raw}',
              file=sys.stderr)
        return 1
    names = target.get('names') or {}
    chat_key, _, thread_key = source_key.rpartition('_')

    def re_register(fresh: Dict[str, Dict[str, dict]], ck=chat_key,
                    tk=thread_key) -> None:
        fresh.setdefault(ck, {})[tk] = {
            'name': names.get('from') or f'Restored {tk}',
            'description': names.get('description') or '',
            'channel': 'telegram'}
    update_registry_locked(paths['topic_names'], re_register)
    append_audit_entry(paths, {
        'ts': now_utc.isoformat(), 'kind': 'migration',
        'action': 'migration-undone', 'decision': 'migration',
        'from': source_key, 'to': target.get('to'), 'lineage': None,
        'tokens': [], 'evidence': {}, 'refId': _new_ref_id(),
        'immuneUntil': None, 'undoableUntil': None,
        'reason': f'undo of {target.get("refId")}'})
    print(f"undo: re-registered {source_key} as '{names.get('from')}' "
          '(routing restored; brain text stays)')
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description='Nightly topic consolidation (deterministic; no LLM)')
    parser.add_argument('--min-turns', type=int, default=MIN_TURNS,
                        help=f'activity floor K (default {MIN_TURNS})')
    parser.add_argument('--overlap-threshold', type=float, default=OVERLAP_THRESHOLD,
                        help=f'title token containment threshold (default {OVERLAP_THRESHOLD})')
    parser.add_argument('--window-hours', type=float, default=WINDOW_HOURS,
                        help=f'census window in hours (default {WINDOW_HOURS})')
    parser.add_argument('--top-activity-guard', type=int, default=TOP_ACTIVITY_GUARD,
                        help=f'most-active topics never merged (default {TOP_ACTIVITY_GUARD})')
    parser.add_argument('--dry-run', action='store_true',
                        help='report candidates without writing anything')
    parser.add_argument('--pa-home', default=None,
                        help='override PA_HOME (testing)')
    # Optional subcommand: absent → the nightly census path (the
    # memory-consolidation skill invokes this script bare, no flags).
    subparsers = parser.add_subparsers(dest='command')
    merge_parser = subparsers.add_parser(
        'merge', help='merge explicit --from/--into pairs (WP-D, 2026-09-23; '
                      'dry run unless --yes)')
    merge_parser.add_argument('--from', dest='sources', action='append',
                              required=True, metavar='TOPIC_KEY',
                              help='source topic key to absorb (repeatable, '
                                   'i-th --into receives the i-th --from)')
    merge_parser.add_argument('--into', dest='targets', action='append',
                              required=True, metavar='TOPIC_KEY',
                              help='target topic key to merge into (repeatable)')
    merge_parser.add_argument('--create-target', action='store_true',
                              help='create an absent target topic first '
                                   '(requires --target-name and '
                                   '--target-description for it)')
    merge_parser.add_argument('--target-name', dest='target_names',
                              action='append', default=None, metavar='NAME',
                              help='name for the i-th --into target: creates '
                                   'it with --create-target, renames it '
                                   'otherwise')
    merge_parser.add_argument('--target-description', dest='target_descriptions',
                              action='append', default=None, metavar='TEXT',
                              help='pinned description for an --create-target '
                                   'topic')
    merge_parser.add_argument('--yes', action='store_true',
                              help='apply (default: dry run, no API calls)')
    taxonomy_parser = subparsers.add_parser(
        'taxonomy', help='run the fixed-taxonomy pass alone (spec §4.7; '
                         'dry run unless --yes)')
    taxonomy_parser.add_argument('--yes', action='store_true',
                                 help='apply (default: dry run)')
    taxonomy_parser.add_argument('--undo', metavar='REFID', default=None,
                                 help='undo the taxonomy decision with this '
                                      'refId (un-merge/un-split/un-add/un-hide)')
    migrate_parser = subparsers.add_parser(
        'migrate', help='apply the migration manifest (spec §4.8; seed night '
                        '0, then ≤5 folds per night; dry run unless --yes)')
    migrate_parser.add_argument('--manifest', required=True, metavar='PATH',
                                help='path to migration-manifest.json')
    migrate_parser.add_argument('--night', type=int, default=None, metavar='N',
                                help='apply only night N (0 = seed night; '
                                     'omit = the oldest unapplied night)')
    migrate_parser.add_argument('--dry-run', action='store_true',
                                help='print the plan without writing (the '
                                     'default when --yes is absent)')
    migrate_parser.add_argument('--yes', action='store_true',
                                help='apply (default: dry run)')
    migrate_parser.add_argument('--undo', metavar='TOPIC_KEY', default=None,
                                help='re-register this folded source from its '
                                     'newest migration row (7-day window)')
    args = parser.parse_args(argv)

    if args.pa_home:
        os.environ['PA_HOME'] = args.pa_home
    if args.command == 'merge':
        return cmd_merge(args)
    if args.command == 'taxonomy':
        return cmd_taxonomy(args)
    if args.command == 'migrate':
        return cmd_migrate(args)
    return run(min_turns=args.min_turns,
               overlap_threshold=args.overlap_threshold,
               window_hours=args.window_hours,
               top_activity_guard=args.top_activity_guard,
               dry_run=args.dry_run)


if __name__ == '__main__':
    sys.exit(main())
