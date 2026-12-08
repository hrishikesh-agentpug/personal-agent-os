#!/usr/bin/env python3
"""Tests for topic_consolidation.py (nightly topic merge, 2026-09-14).

Pure-function tests for census/overlap/candidate selection plus end-to-end
merge tests over real files in a temp PA_HOME. Fixture timestamps are always
computed relative to now (absolute dates go stale and silently flip window
edges).

Fixture convention: topics 5/6/7 carry high activity so the candidates under
test sit OUTSIDE the top-3-by-activity guard — otherwise the guard's
slots are occupied by the pair being tested and the guard, not the rule
under test, decides the outcome.
"""

import json
import os
import re
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import dir_lock_refusal  # noqa: E402
import topic_consolidation as tc  # noqa: E402

# The +05:30 stamp fixtures below are the configured-offset shape, so this
# file pins PA_TZ_OFFSET_MINUTES=330 at load rather than inheriting ambient.
os.environ['PA_TZ_OFFSET_MINUTES'] = '330'


def now_utc() -> datetime:
    return NOW


def iso(dt: datetime) -> str:
    return dt.isoformat().replace('+00:00', 'Z')


def within(hours_ago: float = 1.0) -> str:
    return iso(now_utc() - timedelta(hours=hours_ago))


NOW = datetime(2026, 9, 14, 18, 30, 0, tzinfo=timezone.utc)


class _FrozenDateTime(datetime):
    """run() reads datetime.now(timezone.utc); freezing the module attribute
    makes window-relative fixtures deterministic no matter the wall clock."""

    @classmethod
    def now(cls, tz=None):  # noqa: N805 — classmethod on a datetime subclass
        return NOW.astimezone(tz) if tz is not None else NOW


class TopicConsolidationTestBase(unittest.TestCase):
    """Shared PA_HOME-scoped fixture helpers."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix='tc-test-')
        self.pa_home = os.path.join(self.test_dir, 'pa')
        os.makedirs(self.pa_home, exist_ok=True)
        self.paths = tc.resolve_paths(self.pa_home)
        self.prev_pa_home = os.environ.get('PA_HOME')
        os.environ['PA_HOME'] = self.pa_home
        self.prev_datetime = tc.datetime
        tc.datetime = _FrozenDateTime

    def tearDown(self):
        tc.datetime = self.prev_datetime
        if self.prev_pa_home is not None:
            os.environ['PA_HOME'] = self.prev_pa_home
        else:
            del os.environ['PA_HOME']

    # ── fixture builders ──────────────────────────────────────────────────────

    def write_registry(self, topics: dict):
        path = self.paths['topic_names']
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(json.dumps(topics))

    def write_archive(self, turns):
        with open(self.paths['conversation_history'], 'w', encoding='utf-8') as f:
            for t in turns:
                f.write(json.dumps(t) + '\n')

    def write_brain(self, topic_key: str, content: str):
        brain_dir = os.path.join(self.paths['topic_brains_dir'], topic_key)
        os.makedirs(brain_dir, exist_ok=True)
        with open(os.path.join(brain_dir, 'BRAIN.md'), 'w', encoding='utf-8') as f:
            f.write(content)

    def read_brain(self, topic_key: str) -> str:
        with open(os.path.join(self.paths['topic_brains_dir'], topic_key, 'BRAIN.md'),
                  encoding='utf-8') as f:
            return f.read()

    def write_exempt(self, rows: dict):
        os.makedirs(os.path.dirname(self.paths['exempt_registry']), exist_ok=True)
        with open(self.paths['exempt_registry'], 'w', encoding='utf-8') as f:
            json.dump(rows, f)

    def write_thread_store(self, topic_key: str, records: dict):
        os.makedirs(self.paths['topic_threads_dir'], exist_ok=True)
        with open(os.path.join(self.paths['topic_threads_dir'], f'{topic_key}.json'),
                  'w', encoding='utf-8') as f:
            json.dump(records, f)

    def write_task_store(self, topic_key: str, tasks, running=None, suffix='.json'):
        os.makedirs(self.paths['topic_tasks_dir'], exist_ok=True)
        with open(os.path.join(self.paths['topic_tasks_dir'], f'{topic_key}{suffix}'),
                  'w', encoding='utf-8') as f:
            json.dump(running if suffix == '.running.json' else tasks, f)


def _fake_mint(registry_path):
    """tc.mint_pwa_lane stand-in: inserts the pwa row at the next '0' seq of
    the test registry (the real spine's allocation shape) and returns
    ('minted', '0_<seq>'); an existing same-named '0' row is ('reused', key).
    `fake.calls` records (name, description, pa_home)."""
    def fake(name, description, pa_home):
        fake.calls.append((name, description, pa_home))
        with open(registry_path, encoding='utf-8') as f:
            registry = json.load(f)
        lane = registry.setdefault('0', {})
        for seq, row in lane.items():
            if isinstance(row, dict) and row.get('name', '').lower() == name.lower():
                return 'reused', f'0_{seq}'
        seq = max([int(k) for k in lane] or [0]) + 1
        lane[str(seq)] = {'name': name, 'description': description, 'channel': 'pwa'}
        with open(registry_path, 'w', encoding='utf-8') as f:
            json.dump(registry, f)
        return 'minted', f'0_{seq}'
    fake.calls = []
    return fake


REGISTRY = {
    '-100111': {
        '1': {'name': 'whatsapp-drafts', 'description': 'drafts'},
        '2': {'name': 'whatsapp-integration', 'description': 'integration',
              'guide_message_id': 42},
        '3': {'name': 'claude-support'},
        '4': {'name': 'zclaude-support'},
        '0': {'name': 'general-knowledge'},
        '5': {'name': 'health'},
        '6': {'name': 'travel'},
        '7': {'name': 'equipment'},
    },
}

# Single-chat registry for tests where the pair under test needs to merge.
# The two-chat variant lives only in the collision test — a duplicate thread
# id anywhere in the registry blocks that thread EVERYWHERE, by design.

# Guard filler: 5/6/7 are the day's busy topics so 1-4 sit outside top-3.
GUARD_FILLER_CENSUS = {5: 12, 6: 11, 7: 10}


class CensusTests(TopicConsolidationTestBase):
    def test_counts_window_per_thread(self):
        self.write_archive([
            {'thread_id': 1, 'timestamp': within(1)},
            {'thread_id': 1, 'timestamp': within(2)},
            {'thread_id': 2, 'timestamp': within(3)},
        ])
        counts = tc.census_turns(self.paths['conversation_history'], now_utc(), 24)
        self.assertEqual(counts, {1: 2, 2: 1})

    def test_window_edges_and_hygiene(self):
        self.write_archive([
            {'thread_id': 5, 'timestamp': within(24)},           # boundary: exactly at cutoff counts
            {'thread_id': 1, 'timestamp': within(25)},           # too old
            {'thread_id': 2, 'timestamp': iso(now_utc() + timedelta(hours=1))},  # future
            {'thread_id': 3, 'timestamp': '1970-01-01T00:00:00.000Z'},  # epoch sentinel
            {'thread_id': 3, 'timestamp': 'not-a-date'},         # unparseable
            {'thread_id': 0, 'timestamp': within(1)},            # thread 0 never counted
            {'timestamp': within(1)},                            # no thread_id
            {'thread_id': True, 'timestamp': within(1)},         # bool thread_id
            {'thread_id': 4, 'timestamp': within(0.5)},          # valid
            'not json at all',
        ])
        counts = tc.census_turns(self.paths['conversation_history'], now_utc(), 24)
        self.assertEqual(counts, {5: 1, 4: 1})

    def test_missing_archive_is_empty(self):
        self.assertEqual(tc.census_turns(
            os.path.join(self.pa_home, 'absent.jsonl'), now_utc(), 24), {})


class OverlapTests(TopicConsolidationTestBase):
    def test_tokenize_drops_stopwords_keeps_digits(self):
        # 'claude' is meaningful signal; only the generic 'support' drops.
        self.assertEqual(tc.tokenize('Claude-Support!'), {'claude'})
        self.assertEqual(tc.tokenize('whatsapp-2'), {'2', 'whatsapp'})

    def test_containment_edges(self):
        self.assertEqual(tc.title_overlap('whatsapp-drafts', 'whatsapp'), 1.0)
        self.assertEqual(tc.title_overlap('health', 'travel'), 0.0)
        # Shared stopword only — the per-worker support topics must NOT overlap.
        self.assertEqual(tc.title_overlap('claude-support', 'zclaude-support'), 0.0)
        self.assertAlmostEqual(tc.title_overlap('whatsapp-drafts', 'whatsapp-integration'), 0.5)
        self.assertEqual(tc.title_overlap('support', 'misc'), 0.0)  # empty token sets

    def test_containment_uses_smaller_name(self):
        # 1 of the small name's 2 tokens covered = 0.5 even though the large
        # name has many more tokens.
        self.assertAlmostEqual(
            tc.title_overlap('farm-plans', 'farm-tarlo-p2 long name here'), 0.5)


class PlanTests(TopicConsolidationTestBase):
    def plan(self, census=None, exempt=None, registry=REGISTRY):
        return tc.plan_merges(registry, census or {}, exempt or {}, self.paths)

    def source_reasons(self, skipped):
        return {s['topic']: s['reason'] for s in skipped}

    def test_default_rules_are_frozen_values(self):
        self.assertEqual(tc.MIN_TURNS, 3)
        self.assertEqual(tc.OVERLAP_THRESHOLD, 0.5)
        self.assertEqual(tc.TOP_ACTIVITY_GUARD, 3)
        self.assertEqual(tc.WINDOW_HOURS, 24)

    def test_activity_floor_edge(self):
        # Exactly K turns (topic 3, 3 turns, outside top-3 guard) → skipped at
        # the floor; K-1 turns (topic 1) → candidate.
        census = {**GUARD_FILLER_CENSUS, 1: 2, 2: 9, 3: 3}
        merges, skipped = self.plan(census=census)
        reasons = self.source_reasons(skipped)
        self.assertIn('activity-floor', reasons['-100111_3'])
        by_source = {m['source']: m for m in merges}
        self.assertIn('-100111_1', by_source)
        self.assertEqual(by_source['-100111_1']['target'], '-100111_2')

    def test_top_activity_guard_protects_busy_topics(self):
        # Ranks: 5(12), 2(4), 3(2), then the 1-turn tail. Topic 3 is sub-floor
        # BUT rank-3 → the guard protects it as part of the day's pattern;
        # topic 1 (rank-4, 1 turn) sits outside the guard and merges normally.
        census = {5: 12, 2: 4, 3: 2, 7: 1, 1: 1}
        merges, skipped = self.plan(census=census)
        reasons = self.source_reasons(skipped)
        self.assertIn('top-3-by-activity', reasons['-100111_3'])
        self.assertEqual([m['source'] for m in merges], ['-100111_1'])

    def test_guard_uses_only_topics_with_activity(self):
        # Only topics 1 and 2 have turns; 0-turn topics never occupy guard
        # slots, but 1 and 2 themselves ARE the day's activity → protected.
        census = {1: 2, 2: 9}
        merges, skipped = self.plan(census=census)
        self.assertEqual(merges, [])
        self.assertIn('top-3-by-activity', self.source_reasons(skipped)['-100111_1'])

    def test_overlap_threshold_edge(self):
        # whatsapp-drafts vs whatsapp-integration = exactly 0.5 → merges.
        # claude-support vs zclaude-support = 0.0 → never merges even though
        # both are quiet.
        census = {**GUARD_FILLER_CENSUS, 1: 1, 2: 9, 3: 1, 4: 8}
        merges, skipped = self.plan(census=census)
        by_source = {m['source']: m for m in merges}
        self.assertIn('-100111_1', by_source)
        self.assertNotIn('-100111_3', by_source)
        self.assertIn('no-overlapping-larger-topic',
                      self.source_reasons(skipped)['-100111_3'])

    def test_target_must_be_strictly_larger_and_at_floor(self):
        # The only overlapping target (topic 2) has 2 turns — below the floor
        # and not strictly larger than the source → nothing merges.
        census = {**GUARD_FILLER_CENSUS, 1: 2, 2: 2}
        merges, skipped = self.plan(census=census)
        self.assertEqual(merges, [])
        self.assertIn('no-overlapping-larger-topic',
                      self.source_reasons(skipped)['-100111_1'])

    def test_general_topic_never_merged(self):
        merges, skipped = self.plan(census=dict(GUARD_FILLER_CENSUS))
        self.assertIn('general-topic', self.source_reasons(skipped)['-100111_0'])
        self.assertEqual(merges, [])

    def test_exempt_rows_never_merged(self):
        self.write_exempt({'-100111_1': 'one-off'})
        census = {**GUARD_FILLER_CENSUS, 1: 1, 2: 9}
        merges, skipped = self.plan(
            census=census,
            exempt=tc.load_exempt_registry(self.paths['exempt_registry']))
        self.assertEqual(merges, [])
        self.assertIn('operator-flagged', self.source_reasons(skipped)['-100111_1'])

    def test_exempt_target_not_eligible(self):
        # 2 overlaps 1 and is larger, but is operator-flagged → no merge.
        self.write_exempt({'-100111_2': 'pinned-guide'})
        census = {**GUARD_FILLER_CENSUS, 1: 1, 2: 9}
        merges, _ = self.plan(
            census=census,
            exempt=tc.load_exempt_registry(self.paths['exempt_registry']))
        self.assertEqual(merges, [])

    def test_thread_collision_blocks_both(self):
        registry = {
            '-100111': {'1': {'name': 'whatsapp-drafts'},
                        '2': {'name': 'whatsapp-integration'},
                        '5': {'name': 'health'}},
            '-100222': {'2': {'name': 'other-chat-topic'},
                        '5': {'name': 'other-filler'}},
        }
        census = {5: 12, 2: 9, 1: 1}
        merges, skipped = self.plan(registry=registry, census=census)
        reasons = self.source_reasons(skipped)
        self.assertIn('thread-id-collision', reasons['-100111_2'])
        self.assertIn('thread-id-collision', reasons['-100222_2'])
        # The colliding thread is also excluded as a merge TARGET.
        self.assertEqual(merges, [])

    def assert_blocked_by_active_records(self, setup_store):
        setup_store()
        census = {**GUARD_FILLER_CENSUS, 1: 1, 2: 9}
        merges, skipped = self.plan(census=census)
        self.assertEqual(merges, [])
        self.assertIn('active-records', self.source_reasons(skipped)['-100111_1'])

    def test_running_orchestrator_thread_blocks(self):
        self.assert_blocked_by_active_records(lambda: self.write_thread_store(
            '-100111_1', {'t-5': {'id': 't-5', 'status': 'running'}}))

    def test_queued_orchestrator_thread_blocks(self):
        self.assert_blocked_by_active_records(lambda: self.write_thread_store(
            '-100111_1', {'t-5': {'id': 't-5', 'status': 'queued'}}))

    def test_inflight_topic_task_blocks(self):
        self.assert_blocked_by_active_records(lambda: self.write_task_store(
            '-100111_1', [], running=[{'id': 'tt-1'}], suffix='.running.json'))

    def test_open_topic_task_blocks(self):
        self.assert_blocked_by_active_records(lambda: self.write_task_store(
            '-100111_1', [{'id': 'tt-2'}]))

    def test_operator_notes_are_not_live_records(self):
        # .notes.json is durable operator state, not live work — presence
        # alone must not block a merge (the merge never touches notes).
        self.write_task_store('-100111_1', None, suffix='.notes.json')
        census = {**GUARD_FILLER_CENSUS, 1: 1, 2: 9}
        merges, _ = self.plan(census=census)
        self.assertEqual([m['source'] for m in merges], ['-100111_1'])

    def test_terminal_threads_do_not_block(self):
        self.write_thread_store('-100111_1', {
            't-5': {'id': 't-5', 'status': 'done'},
            't-6': {'id': 't-6', 'status': 'cancelled'}})
        census = {**GUARD_FILLER_CENSUS, 1: 1, 2: 9}
        merges, _ = self.plan(census=census)
        self.assertEqual([m['source'] for m in merges], ['-100111_1'])

    def test_target_pick_highest_overlap_then_turns(self):
        registry = {'-100111': {
            '1': {'name': 'farm-visits'},
            '2': {'name': 'farm-plans'},        # overlap 0.5, 9 turns
            '3': {'name': 'farm-visits-log'},   # overlap 1.0, 4 turns
            '9': {'name': 'unrelated-stuff'},   # guard filler, no overlap
        }}
        census = {9: 12, 2: 9, 3: 4, 1: 1}
        merges, _ = self.plan(registry=registry, census=census)
        self.assertEqual(merges[0]['target'], '-100111_3')  # overlap outranks turns

        registry['-100111']['4'] = {'name': 'farm-visits-archive'}  # 1.0 too, more turns
        census[4] = 12
        merges, _ = self.plan(registry=registry, census=census)
        self.assertEqual(merges[0]['target'], '-100111_4')  # tie broken by turns


class ExplicitMergeTests(TopicConsolidationTestBase):
    """WP-D (2026-09-23): `merge --from <key> --into <key>` explicit mode.

    Same postconditions as the census path (absorbed section, folded-into
    stamp, registry removal) but with operator-chosen pairs, dry-run default,
    per-pair fail-soft, and `TOPIC_MERGE_RESULT:` summary. API surface is
    monkeypatched — no network; the seam functions get their own stub-server
    tests below."""

    def setUp(self):
        super().setUp()
        self.prev_token = os.environ.pop('TELEGRAM_BOT_TOKEN', None)

    def tearDown(self):
        if self.prev_token is not None:
            os.environ['TELEGRAM_BOT_TOKEN'] = self.prev_token
        super().tearDown()

    def write_pair_fixture(self):
        self.write_registry({
            '-100111': {
                '1': {'name': 'whatsapp-drafts', 'description': 'drafts'},
                '2': {'name': 'whatsapp-integration', 'description': 'integration',
                      'guide_message_id': 42},
            },
        })
        self.write_brain('-100111_1',
                         '# whatsapp-drafts\n\n> Summary: Drafting replies.\n\n- Note one\n')
        self.write_brain('-100111_2', '# whatsapp-integration\n\n> Summary: Integration state.\n')

    def merge_cmd(self, *argv):
        import io
        from unittest.mock import patch
        buf, err = io.StringIO(), io.StringIO()
        with patch('sys.stdout', buf), patch('sys.stderr', err):
            rc = tc.main(['merge', *argv])
        return rc, buf.getvalue(), err.getvalue()

    def load_registry(self):
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            return json.load(f)

    def read_audit_rows(self):
        with open(self.paths['consolidation_audit'], encoding='utf-8') as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_explicit_merge_end_to_end(self):
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('TOPIC_MERGE_RESULT: merged=1 failed=0 skipped=0', out)

        target = self.read_brain('-100111_2')
        self.assertIn('## Absorbed from whatsapp-drafts (', target)
        self.assertIn('> Summary: Drafting replies.', target)
        # 3a: exactly one stamp line — the target's own watermark. No archive
        # and no stamps in this fixture, so covers falls back to 'none'.
        self.assertEqual(target.count('topic-brain:'), 1)
        self.assertIn('covers=none', target)
        self.assertNotIn('covers= ', target)

        source = self.read_brain('-100111_1')
        self.assertIn('folded-into=-100111_2', source)

        registry = self.load_registry()
        self.assertNotIn('1', registry['-100111'])
        self.assertEqual(registry['-100111']['2'],
                         {'name': 'whatsapp-integration', 'description': 'integration',
                          'guide_message_id': 42})

    def test_explicit_merge_dry_run_default_writes_nothing(self):
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2')
        self.assertEqual(rc, 0)
        self.assertIn("MERGE -100111_1 ('whatsapp-drafts') -> -100111_2 "
                      "('whatsapp-integration')", out)
        self.assertIn('DRY-RUN: 1 merge(s) planned (pass --yes to apply)', out)
        registry = self.load_registry()
        self.assertIn('1', registry['-100111'])
        self.assertNotIn('Absorbed from', self.read_brain('-100111_2'))
        self.assertNotIn('folded-into', self.read_brain('-100111_1'))
        self.assertFalse(os.path.exists(self.paths['consolidation_audit']))

    def test_explicit_merge_counts_mismatch_is_an_error(self):
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2',
                                      '--into=-100111_1')
        self.assertEqual(rc, 1)
        self.assertIn('ERROR: each --from needs exactly one --into (got 1 sources, '
                      '2 targets)', out)

    def test_explicit_merge_skip_missing_source(self):
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_9', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_9: source not in the registry', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)
        self.assertIn('1', self.load_registry()['-100111'])

    def test_explicit_merge_skip_source_already_folded(self):
        self.write_pair_fixture()
        self.write_brain('-100111_1',
                         '<!-- topic-brain: consolidated=2026-09-01T10:00:00+05:30 '
                         'covers=2026-09-10T00:00:00.000Z folded-into=-100111_2 -->\n'
                         '# whatsapp-drafts\n')
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1: already merged (folded-into=-100111_2)', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)

    def test_explicit_merge_fail_soft_on_write_failure_exits_1(self):
        self.write_pair_fixture()
        saved = tc.save_registry

        def boom(path, data):
            raise OSError('disk full')

        tc.save_registry = boom
        try:
            rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2',
                                          '--yes')
        finally:
            tc.save_registry = saved
        self.assertEqual(rc, 1)
        self.assertIn('FAILED -100111_1:', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=1 skipped=0', out)
        # Fail-closed: the source is STILL registered.
        self.assertIn('1', self.load_registry()['-100111'])

    def test_explicit_merge_create_target_mints_pwa_lane(self):
        # WP-6: --create-target mints a pwa lane through the mint spine and the
        # pair merges into it.
        self.write_registry({'-100111': {'1': {'name': 'tax-registration', 'description': 'gst'}}})
        self.write_brain('-100111_1', '# tax-registration\n\n- Filing notes\n')
        fake = _fake_mint(self.paths['topic_names'])
        saved = tc.mint_pwa_lane
        tc.mint_pwa_lane = fake
        try:
            rc, out, err = self.merge_cmd(
                '--from=-100111_1', '--into=-100111_777', '--create-target',
                '--target-name', 'Compliance',
                '--target-description', 'Government and regulatory compliance work.',
                '--yes')
        finally:
            tc.mint_pwa_lane = saved
        self.assertEqual(rc, 0, out)
        self.assertEqual(fake.calls, [('Compliance',
                                       'Government and regulatory compliance work.',
                                       self.pa_home)])
        self.assertIn("created target 'Compliance' (0_1)", out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=1 failed=0 skipped=0', out)
        registry = self.load_registry()
        self.assertNotIn('1', registry['-100111'])
        self.assertEqual(registry['0']['1']['name'], 'Compliance')
        self.assertEqual(registry['0']['1']['channel'], 'pwa')
        self.assertIn('## Absorbed from tax-registration (', self.read_brain('0_1'))
        self.assertIn('folded-into=0_1', self.read_brain('-100111_1'))

    def test_explicit_merge_create_target_mint_failure_is_failed_not_merged(self):
        self.write_registry({'-100111': {'1': {'name': 'tax-registration', 'description': 'gst'}}})
        self.write_brain('-100111_1', '# tax-registration\n\n- Filing notes\n')

        def boom(name, description, pa_home):
            raise RuntimeError('pa CLI not found')
        saved = tc.mint_pwa_lane
        tc.mint_pwa_lane = boom
        try:
            rc, out, err = self.merge_cmd(
                '--from=-100111_1', '--into=-100111_777', '--create-target',
                '--target-name', 'Compliance',
                '--target-description', 'Government and regulatory compliance work.',
                '--yes')
        finally:
            tc.mint_pwa_lane = saved
        self.assertEqual(rc, 1)
        self.assertIn('FAILED -100111_1: pwa lane mint failed (pa CLI not found)', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=1 skipped=0', out)
        registry = self.load_registry()
        self.assertIn('1', registry['-100111'])
        self.assertNotIn('777', registry['-100111'])
        self.assertIn('# tax-registration', self.read_brain('-100111_1'))

    def test_explicit_merge_create_target_requires_name_and_description(self):
        self.write_registry({'-100111': {'1': {'name': 'tax-registration'}}})
        def refuse(*a):
            raise AssertionError('mint_pwa_lane must not be called')
        saved_create = tc.mint_pwa_lane
        tc.mint_pwa_lane = refuse
        try:
            rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_777',
                                          '--create-target', '--yes')
        finally:
            tc.mint_pwa_lane = saved_create
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1:', out)
        self.assertIn('--create-target requires --target-name and --target-description',
                      out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)
        self.assertNotIn('777', self.load_registry()['-100111'])

    def test_explicit_merge_absent_target_without_create_flag_skips(self):
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_777',
                                      '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1: target -100111_777 not in the registry '
                      '(pass --create-target)', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)

    def test_explicit_merge_rename_telegram_target_is_skipped(self):
        # WP-6: a telegram-keyed target is frozen - the rename is refused and
        # the pair is SKIPPED (not FAILED, no merge).
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2',
                                      '--target-name', 'Vehicle Assets', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIPPED -100111_1: target -100111_2 is a frozen telegram-keyed '
                      'row (rename refused)', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)
        registry = self.load_registry()
        self.assertEqual(registry['-100111']['2']['name'], 'whatsapp-integration')
        self.assertIn('1', registry['-100111'])
        self.assertNotIn('Absorbed from', self.read_brain('-100111_2'))

    def test_explicit_merge_rename_pwa_target_is_registry_rename(self):
        self.write_registry({
            '-100111': {'1': {'name': 'whatsapp-drafts', 'description': 'drafts'}},
            '0': {'4': {'name': 'Vehicle Stuff', 'description': 'cars',
                        'channel': 'pwa'}}})
        self.write_brain('-100111_1', '# whatsapp-drafts\n\n- Note one\n')
        self.write_brain('0_4', '# Vehicle Stuff\n')
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=0_4',
                                      '--target-name', 'Vehicle Assets', '--yes')
        self.assertEqual(rc, 0, out)
        self.assertIn("renamed target to 'Vehicle Assets' (0_4)", out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=1 failed=0 skipped=0', out)
        registry = self.load_registry()
        self.assertEqual(registry['0']['4'], {'name': 'Vehicle Assets',
                                              'description': 'cars',
                                              'channel': 'pwa'})
        self.assertNotIn('1', registry['-100111'])
        self.assertIn('## Absorbed from whatsapp-drafts (', self.read_brain('0_4'))

    def test_explicit_merge_rename_invalid_name_skips(self):
        self.write_pair_fixture()
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2',
                                      '--target-name', 'not a valid name!', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1: invalid target name', out)
        self.assertEqual(self.load_registry()['-100111']['2']['name'],
                         'whatsapp-integration')

    def test_multi_pair_mixed_shape(self):
        """One 10-pair invocation: three create-target pairs mint pwa lanes
        and merge into them, two rename pairs against telegram-keyed targets
        are SKIPPED (frozen), and the five plain multi-source merges keep
        their resurrection invariant - exact-key assertions on the registry
        file, one absorbed section per merged source in each target."""
        registry = {'-100111': {}}
        for tid, name in [(11, 'Source One'), (12, 'Source Two'),
                          (13, 'Source Three'), (14, 'Source Four'),
                          (15, 'Source Five'), (16, 'Source Six'),
                          (17, 'Source Seven'), (18, 'Source Eight'),
                          (19, 'Source Nine'),
                          (20, 'Rename Target One'), (21, 'Rename Target Two'),
                          (30, 'Plain Target One'), (31, 'Plain Target Two')]:
            registry['-100111'][str(tid)] = {'name': name, 'description': f'desc {tid}'}
        self.write_registry(registry)
        for tid in (11, 16, 20, 21, 30, 31):
            self.write_brain(f'-100111_{tid}', f'# topic {tid}\n\n- note\n')

        fake = _fake_mint(self.paths['topic_names'])
        saved_mint = tc.mint_pwa_lane
        tc.mint_pwa_lane = fake
        try:
            rc, out, err = self.merge_cmd(
                # pairs 1-3: create-target - mint a pwa lane, then merge
                '--from=-100111_11', '--into=-100111_9991',
                '--create-target',
                '--target-name', 'Alpha Area',
                '--target-description', 'Alpha description.',
                '--from=-100111_12', '--into=-100111_9992',
                '--create-target',
                '--target-name', 'Beta Area',
                '--target-description', 'Beta description.',
                '--from=-100111_13', '--into=-100111_9993',
                '--create-target',
                '--target-name', 'Gamma Area',
                '--target-description', 'Gamma description.',
                # pairs 4-5: rename telegram-keyed targets - SKIPPED (frozen)
                '--from=-100111_14', '--into=-100111_20',
                '--target-name', 'Renamed One',
                '--from=-100111_15', '--into=-100111_21',
                '--target-name', 'Renamed Two',
                # pairs 6-10: plain merges, multi-source groups - still merge
                '--from=-100111_16', '--into=-100111_30',
                '--from=-100111_17', '--into=-100111_30',
                '--from=-100111_18', '--into=-100111_30',
                '--from=-100111_19', '--into=-100111_31',
                '--from=-100111_20', '--into=-100111_31',
                '--yes')
        finally:
            tc.mint_pwa_lane = saved_mint

        self.assertEqual(rc, 0, out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=8 failed=0 skipped=2', out)
        self.assertEqual(out.count('is a frozen telegram-keyed row (rename refused)'), 2)
        self.assertEqual([c[0] for c in fake.calls],
                         ['Alpha Area', 'Beta Area', 'Gamma Area'])
        registry_after = self.load_registry()
        threads = registry_after['-100111']
        # Merged sources are gone (create pairs 11-13, plain 16-20); the two
        # skipped rename sources REMAIN.
        for tid in (11, 12, 13, 16, 17, 18, 19, 20):
            self.assertNotIn(str(tid), threads)
        for tid in (14, 15):
            self.assertIn(str(tid), threads)
        self.assertEqual(threads['30']['name'], 'Plain Target One')
        # Created targets are pwa lanes, not the requested telegram keys.
        for tid in ('9991', '9992', '9993'):
            self.assertNotIn(tid, threads)
        self.assertEqual({k: v['name'] for k, v in registry_after['0'].items()},
                         {'1': 'Alpha Area', '2': 'Beta Area', '3': 'Gamma Area'})
        # Rename Target Two untouched by its skipped rename.
        self.assertEqual(threads['21']['name'], 'Rename Target Two')
        # Multi-source group: one absorbed section per merged source.
        self.assertEqual(self.read_brain('0_1').count('## Absorbed from '), 1)
        self.assertEqual(self.read_brain('-100111_30').count('## Absorbed from '), 3)
        self.assertEqual(self.read_brain('-100111_31').count('## Absorbed from '), 2)
    def test_validate_topic_name_twin_rules(self):
        self.assertTrue(tc.validate_topic_name('Compliance'))
        self.assertTrue(tc.validate_topic_name('Vehicle Assets'))
        self.assertTrue(tc.validate_topic_name('3D Printing'))
        self.assertFalse(tc.validate_topic_name('not a valid name!'))
        self.assertFalse(tc.validate_topic_name('lower Start'))
        self.assertFalse(tc.validate_topic_name(''))
        self.assertFalse(tc.validate_topic_name('x' * 41))

    def test_explicit_merge_rehomes_open_queued_tasks(self):
        """A1: explicit merge with open queued tasks re-homes them to the target."""
        self.write_pair_fixture()
        # Add 2 open queued tasks to the source
        self.write_task_store('-100111_1', [{'id': 'tt-1', 'title': 'Task One', 'prompt': 'p1'},
                                           {'id': 'tt-2', 'title': 'Task Two', 'prompt': 'p2'}])
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('TOPIC_MERGE_RESULT: merged=1 failed=0 skipped=0', out)

        # Target queue file holds the 2 records
        import os, json
        target_tasks_path = os.path.join(self.paths['topic_tasks_dir'], '-100111_2.json')
        with open(target_tasks_path, 'r', encoding='utf-8') as f:
            target_tasks = json.load(f)
        self.assertEqual(len(target_tasks), 2)
        self.assertEqual(target_tasks[0]['id'], 'tt-1')
        self.assertEqual(target_tasks[1]['id'], 'tt-2')

        # Source file is [] (emptied, not deleted)
        source_tasks_path = os.path.join(self.paths['topic_tasks_dir'], '-100111_1.json')
        with open(source_tasks_path, 'r', encoding='utf-8') as f:
            source_tasks = json.load(f)
        self.assertEqual(source_tasks, [])

        # anchored-rehomed audit row present
        audit_rows = self.read_audit_rows()
        rehomed_rows = [r for r in audit_rows if r.get('action') == 'anchored-rehomed']
        self.assertEqual(len(rehomed_rows), 1)
        self.assertEqual(rehomed_rows[0]['fact_key'], '-100111_1')
        self.assertEqual(rehomed_rows[0]['superseded_key'], '-100111_2')
        self.assertEqual(rehomed_rows[0]['evidence']['tasks'], 2)

        # Registry row for source gone
        registry = self.load_registry()
        self.assertNotIn('1', registry['-100111'])

    def test_explicit_merge_skips_source_with_running_work(self):
        """A2: explicit merge skips source with running thread or in-flight task."""
        self.write_pair_fixture()
        # Add a running thread record
        self.write_thread_store('-100111_1', {'t-5': {'id': 't-5', 'status': 'running'}})
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1: live records (live orchestrator thread t-5 (running)); drain and re-run', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)
        # Registry row still present
        self.assertIn('1', self.load_registry()['-100111'])
        # Running file byte-untouched
        import os, json
        thread_path = os.path.join(self.paths['topic_threads_dir'], '-100111_1.json')
        with open(thread_path, 'r', encoding='utf-8') as f:
            thread_data = json.load(f)
        self.assertEqual(thread_data['t-5']['status'], 'running')

        # Also test with .running.json (clean up thread store first)
        self.write_pair_fixture()
        thread_path = os.path.join(self.paths['topic_threads_dir'], '-100111_1.json')
        if os.path.exists(thread_path):
            os.remove(thread_path)
        self.write_task_store('-100111_1', [], running=[{'id': 'tt-running'}], suffix='.running.json')
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1: live records (in-flight topic task(s)); drain and re-run', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)
        self.assertIn('1', self.load_registry()['-100111'])

    def test_explicit_merge_skips_source_with_queued_thread(self):
        """A2 variant: queued orchestrator thread also blocks."""
        self.write_pair_fixture()
        self.write_thread_store('-100111_1', {'t-5': {'id': 't-5', 'status': 'queued'}})
        rc, out, err = self.merge_cmd('--from=-100111_1', '--into=-100111_2', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('SKIP -100111_1: live records (live orchestrator thread t-5 (queued)); drain and re-run', out)
        self.assertIn('TOPIC_MERGE_RESULT: merged=0 failed=0 skipped=1', out)
        self.assertIn('1', self.load_registry()['-100111'])


class MintPwaLaneSpineTests(unittest.TestCase):
    """mint_pwa_lane drives the REAL `pa conversation mint` spine (pa/dist) in a
    temp PA_HOME - never the real ~/.pa."""

    @unittest.skipUnless(shutil.which('node') and os.path.exists(os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
        'dist', 'bin', 'pa.js')), 'needs node and pa/dist/bin/pa.js')
    def test_mint_pwa_lane_converts_timeout_to_runtime_error(self):
        # Contract: RuntimeError on ANY failure - cmd_merge's inner handler
        # catches only RuntimeError, so a bare TimeoutExpired would crash the run.
        import subprocess
        saved_run = tc.subprocess.run
        saved_cli, saved_which = tc.PA_CLI_JS, tc.shutil.which

        def boom(*a, **k):
            raise subprocess.TimeoutExpired(cmd='node', timeout=60)
        tc.subprocess.run = boom
        tc.PA_CLI_JS = os.path.abspath(__file__)  # any existing path
        tc.shutil.which = lambda n: 'node'
        try:
            with self.assertRaises(RuntimeError) as ctx:
                tc.mint_pwa_lane('Garden Planning', 'garden work', tempfile.gettempdir())
        finally:
            tc.subprocess.run = saved_run
            tc.PA_CLI_JS, tc.shutil.which = saved_cli, saved_which
        self.assertIn('could not run', str(ctx.exception))

    @unittest.skipUnless(shutil.which('node') and os.path.exists(os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
        'dist', 'bin', 'pa.js')), 'needs node and pa/dist/bin/pa.js')
    def test_mint_pwa_lane_real_spine(self):
        tmp = tempfile.mkdtemp(prefix='tc-mint-')
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        with open(os.path.join(tmp, 'telegram-topic-names.json'), 'w', encoding='utf-8') as f:
            json.dump({'0': {'0': {'name': 'Inbox', 'channel': 'pwa'}}}, f)
        status, key = tc.mint_pwa_lane('Garden Planning', 'garden work', tmp)
        self.assertEqual((status, key), ('minted', '0_1'))
        with open(os.path.join(tmp, 'telegram-topic-names.json'), encoding='utf-8') as f:
            registry = json.load(f)
        self.assertEqual(registry['0']['1'], {'name': 'Garden Planning',
                                              'description': 'garden work',
                                              'channel': 'pwa'})


class MergeTests(TopicConsolidationTestBase):
    def build_fixture(self, source_stamp=None):
        self.write_registry(REGISTRY)
        source_brain = (source_stamp or '') + \
            '# whatsapp-drafts\n\n> Summary: Drafting WhatsApp replies.\n\n- Note one\n- Note two\n'
        self.write_brain('-100111_1', source_brain)
        self.write_brain('-100111_2', '# whatsapp-integration\n\n> Summary: Integration state.\n')
        turns = [{'thread_id': 1, 'timestamp': within(2), 'role': 'user', 'message_id': 1}]
        # Thread 2 is an established home (>= K turns, strictly larger).
        turns += [{'thread_id': 2, 'timestamp': within(1 + i / 24.0), 'message_id': 100 + i}
                  for i in range(4)]
        # Guard filler: 3 turns each so 5/6 rank above topic 1's single turn
        # (rank ties fall to thread id, and id 1 sorts first).
        turns += [{'thread_id': tid, 'timestamp': within(1), 'message_id': 200 + tid + i}
                  for tid in (5, 6, 7) for i in range(3)]
        self.write_archive(turns)

    def load_registry(self):
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            return json.load(f)

    def run_direct_merge(self, source_key='-100111_1', target_key='-100111_2',
                         source_name='whatsapp-drafts',
                         target_name='whatsapp-integration'):
        """Direct merge_topic invocation over REAL files: registry loaded from
        the written registry file, brains/archive already on disk."""
        self.write_registry(REGISTRY)
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            registry = json.load(f)
        merge = {'source': source_key, 'target': target_key,
                 'source_name': source_name, 'source_turns': 1,
                 'target_name': target_name}
        return tc.merge_topic(merge, registry, self.paths['topic_names'],
                              self.paths, '2026-09-25', now_utc())

    def read_audit_rows(self):
        with open(self.paths['consolidation_audit'], encoding='utf-8') as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_merge_end_to_end(self):
        self.build_fixture()
        rc = tc.run(pa_home=self.pa_home)
        self.assertEqual(rc, 0)

        target = self.read_brain('-100111_2')
        self.assertIn('## Absorbed from whatsapp-drafts (', target)
        self.assertIn('> Summary: Drafting WhatsApp replies.', target)
        self.assertIn('- Note two', target)
        # 3a: the target now legitimately carries EXACTLY ONE stamp line (its
        # own watermark); absorbed stamp lines still must not ride along.
        self.assertEqual(target.count('topic-brain:'), 1)
        self.assertTrue(target.startswith(
            '# whatsapp-integration\n<!-- topic-brain: consolidated='))
        # Archive max for thread 2 = within(1) under the frozen NOW.
        self.assertIn('covers=2026-09-14T17:30:00Z -->', target)
        self.assertNotIn('consolidated= ', target)
        self.assertNotIn('covers= ', target)

        source = self.read_brain('-100111_1')
        self.assertIn('folded-into=-100111_2', source)

        registry = self.load_registry()
        self.assertNotIn('1', registry['-100111'])
        # Sibling entries and their non-name fields survive verbatim.
        self.assertEqual(registry['-100111']['2'],
                         {'name': 'whatsapp-integration',
                          'description': 'integration', 'guide_message_id': 42})

        with open(self.paths['consolidation_audit'], encoding='utf-8') as f:
            rows = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['action'], 'topic-merged')
        self.assertEqual(rows[0]['fact_key'], '-100111_1')
        self.assertEqual(rows[0]['superseded_key'], '-100111_2')

    def test_merge_with_existing_stamp_preserves_values(self):
        self.build_fixture(
            source_stamp='<!-- topic-brain: consolidated=2026-09-01T10:00:00+05:30 '
                         'covers=2026-09-10T00:00:00.000Z -->\n')
        rc = tc.run(pa_home=self.pa_home)
        self.assertEqual(rc, 0)
        source = self.read_brain('-100111_1')
        self.assertIn('consolidated=2026-09-01T10:00:00+05:30', source)
        self.assertIn('covers=2026-09-10T00:00:00.000Z', source)
        self.assertIn('folded-into=-100111_2', source)
        # The absorbed SOURCE stamp still must not ride along into the target
        # (strip_stamp_lines) — the target's single stamp is its own watermark.
        target = self.read_brain('-100111_2')
        self.assertEqual(target.count('topic-brain:'), 1)

    def test_merge_without_source_brain(self):
        self.build_fixture()
        # Remove the source brain: merge still proceeds (pointer section +
        # registry removal).
        os.remove(os.path.join(self.paths['topic_brains_dir'], '-100111_1', 'BRAIN.md'))
        rc = tc.run(pa_home=self.pa_home)
        self.assertEqual(rc, 0)
        target = self.read_brain('-100111_2')
        self.assertIn('No topic brain existed for the absorbed topic.', target)
        self.assertNotIn('1', self.load_registry()['-100111'])

    def test_merge_into_empty_target_titles_correctly(self):
        """Bug fix (2026-09-25): when the merge target has no brain yet AND
        the absorbed source body starts with its own '# Title', the written
        file must start with '# <target name>' (never the '## Absorbed'
        heading or the source's own title), the stamp must land immediately
        after that title line, there must be exactly one H1 in the file, and
        the source's title must be demoted to H3 under the Absorbed section."""
        self.build_fixture()
        self.write_brain('-100111_1', '# tax-registration\n\n- Filing notes\n')
        # A freshly minted topic has a brain DIR but no BRAIN.md file yet
        # (real create-target flow: topic_consolidation.py L1020-1021).
        os.makedirs(os.path.join(self.paths['topic_brains_dir'], '-100111_777'),
                    exist_ok=True)
        result = self.run_direct_merge(source_key='-100111_1',
                                       target_key='-100111_777',
                                       source_name='tax-registration',
                                       target_name='Compliance')
        self.assertTrue(result['ok'], result.get('error'))
        target = self.read_brain('-100111_777')
        lines = target.split('\n')
        self.assertEqual(lines[0], '# Compliance')
        self.assertTrue(lines[1].startswith('<!-- topic-brain: consolidated='),
                        lines[1])
        self.assertEqual(len(re.findall(r'(?m)^# ', target)), 1)
        self.assertIn('### tax-registration', target)

    def test_merge_falsy_target_name_falls_back_to_target_key(self):
        """Verifier fix (2026-09-25): a caller reading a registry entry via
        `dict.get('name', '')` gets '' when the key is MISSING but None when
        the key is present with an explicit JSON null — append_absorbed_section
        must never write either literally as the title (an f-string would
        otherwise produce '# None', a garbage title worse than the raw-id
        titles this whole fix exists to remove)."""
        self.build_fixture()
        self.write_brain('-100111_1', '# tax-registration\n\n- Filing notes\n')
        os.makedirs(os.path.join(self.paths['topic_brains_dir'], '-100111_778'),
                    exist_ok=True)
        ok = tc.append_absorbed_section(self.paths, '-100111_778', None,
                                        'tax-registration', '2026-09-25',
                                        '# tax-registration\n\n- Filing notes\n')
        self.assertTrue(ok)
        target = self.read_brain('-100111_778')
        self.assertEqual(target.split('\n')[0], '# -100111_778')
        self.assertNotIn('# None', target)

        os.makedirs(os.path.join(self.paths['topic_brains_dir'], '-100111_779'),
                    exist_ok=True)
        ok2 = tc.append_absorbed_section(self.paths, '-100111_779', '',
                                         'tax-registration', '2026-09-25',
                                         '# tax-registration\n\n- Filing notes\n')
        self.assertTrue(ok2)
        target2 = self.read_brain('-100111_779')
        self.assertEqual(target2.split('\n')[0], '# -100111_779')

    def test_registry_failure_leaves_topic_registered(self):
        self.build_fixture()
        saved = tc.save_registry

        def boom(path, data):
            raise OSError('disk full')

        tc.save_registry = boom
        try:
            rc = tc.run(pa_home=self.pa_home)
        finally:
            tc.save_registry = saved
        self.assertEqual(rc, 1)
        # Fail-closed: the topic is STILL registered.
        self.assertIn('1', self.load_registry()['-100111'])

    def test_missing_registry_aborts(self):
        rc = tc.run(pa_home=self.pa_home)
        self.assertEqual(rc, 1)

    def test_dry_run_writes_nothing(self):
        self.build_fixture()
        rc = tc.run(pa_home=self.pa_home, dry_run=True)
        self.assertEqual(rc, 0)
        registry = self.load_registry()
        self.assertIn('1', registry['-100111'])
        self.assertNotIn('Absorbed from', self.read_brain('-100111_2'))
        self.assertFalse(os.path.exists(self.paths['consolidation_audit']))

    def test_activity_floor_holds_end_to_end(self):
        self.build_fixture()
        # Give the candidate 3 turns: at the floor, nothing may merge.
        turns = [{'thread_id': 1, 'timestamp': within(1 + i / 24.0), 'message_id': 300 + i}
                 for i in range(3)]
        turns += [{'thread_id': 2, 'timestamp': within(1), 'message_id': 400}]
        self.write_archive(turns)
        rc = tc.run(pa_home=self.pa_home)
        self.assertEqual(rc, 0)
        self.assertIn('1', self.load_registry()['-100111'])

    def test_result_line_carries_merge_report(self):
        self.build_fixture()
        import io
        from unittest.mock import patch
        buf = io.StringIO()
        with patch('sys.stdout', buf):
            tc.run(pa_home=self.pa_home)
        lines = buf.getvalue().splitlines()
        result_lines = [l for l in lines if l.startswith('TOPIC_CONSOLIDATION_RESULT: ')]
        self.assertEqual(len(result_lines), 1)
        summary = json.loads(result_lines[0].split(': ', 1)[1])
        self.assertEqual(len(summary['merged']), 1)
        self.assertEqual(summary['merged'][0]['source'], '-100111_1')
        self.assertEqual(summary['merged'][0]['source_turns'], 1)
        self.assertEqual(summary['merged'][0]['target_name'], 'whatsapp-integration')

    # ── fixes 3a/3b (spec covers-lag-fixes-spec-20260925) ────────────────────

    def test_merge_target_stamped_when_absent(self):
        """Gate 3a: the live defect — a merge target with NO stamp gains its
        watermark stamp (archive max covers), never an empty value."""
        self.write_brain('-100111_1', '# whatsapp-drafts\n\n- note\n')
        self.write_brain('-100111_2',
                         '# Shopping\n\n> Summary: s.\n\n## Current state\n- x')
        # Thread-2 turns: max must be 18:00Z. A later thread-3 turn must NOT
        # leak into the target's covers (archive_max_ts filters by thread).
        self.write_archive([
            {'thread_id': 2, 'timestamp': '2026-09-24T15:00:00.000Z'},
            {'thread_id': 2, 'timestamp': '2026-09-24T18:00:00.000Z'},
            {'thread_id': 3, 'timestamp': '2026-09-24T23:00:00.000Z'},
        ])
        result = self.run_direct_merge()
        self.assertTrue(result['ok'], result.get('error'))

        target = self.read_brain('-100111_2')
        self.assertTrue(target.startswith(
            '# Shopping\n<!-- topic-brain: consolidated='))
        self.assertIn('covers=2026-09-24T18:00:00.000Z -->', target)
        self.assertEqual(target.count('topic-brain:'), 1)
        self.assertNotIn('consolidated= ', target)
        self.assertNotIn('covers= ', target)
        # Absorbed content intact below the stamp.
        self.assertIn('## Absorbed from whatsapp-drafts (', target)
        self.assertIn('- note', target)

        source = self.read_brain('-100111_1')
        self.assertIn('folded-into=-100111_2', source)

        registry = self.load_registry()
        self.assertNotIn('1', registry['-100111'])

        rows = self.read_audit_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['action'], 'topic-merged')
        self.assertEqual(rows[0]['target_stamp'],
                         {'covers': '2026-09-24T18:00:00.000Z',
                          'had_stamp': False})

    def test_merge_target_existing_stamp_covers_max(self):
        """3a: an already-stamped target keeps its consolidated and advances
        covers to the max candidate (existing < source stamp < archive max)."""
        self.write_brain(
            '-100111_1',
            '<!-- topic-brain: consolidated=2026-09-02T10:00:00+05:30 '
            'covers=2026-09-23T00:00:00.000Z -->\n# whatsapp-drafts\n\n- note\n')
        self.write_brain(
            '-100111_2',
            '<!-- topic-brain: consolidated=2026-09-01T10:00:00+05:30 '
            'covers=2026-09-20T00:00:00.000Z -->\n# Shopping\n\n- x\n')
        self.write_archive([
            {'thread_id': 2, 'timestamp': '2026-09-24T18:00:00.000Z'},
        ])
        result = self.run_direct_merge()
        self.assertTrue(result['ok'], result.get('error'))

        target = self.read_brain('-100111_2')
        self.assertEqual(target.count('topic-brain:'), 1)
        self.assertIn('consolidated=2026-09-01T10:00:00+05:30', target)
        # Archive max (09-24) beats the old covers (09-20) and the source
        # stamp's covers (09-23); the ORIGINAL string is written.
        self.assertIn('covers=2026-09-24T18:00:00.000Z -->', target)

        rows = self.read_audit_rows()
        self.assertEqual(rows[0]['target_stamp'],
                         {'covers': '2026-09-24T18:00:00.000Z',
                          'had_stamp': True})

    def test_merge_target_covers_none_without_candidates(self):
        """3a: no archive and stamp-less brains -> covers=none (never empty),
        plus a stderr warning."""
        import io
        from unittest.mock import patch
        self.write_brain('-100111_1', '# whatsapp-drafts\n\n- note\n')
        self.write_brain('-100111_2', '# Shopping\n\n- x\n')
        err = io.StringIO()
        with patch('sys.stderr', err):
            result = self.run_direct_merge()
        self.assertTrue(result['ok'], result.get('error'))
        self.assertIn('no ISO timestamp candidate', err.getvalue())

        target = self.read_brain('-100111_2')
        self.assertIn('covers=none', target)
        self.assertNotIn('covers= ', target)
        self.assertNotIn('consolidated= ', target)

    def test_fold_stamp_without_prior_stamp_has_values(self):
        """Gate 3b: folding a stamp-less source writes computed
        consolidated/covers (archive max), never the empty-value stamp."""
        self.write_brain('-100111_1',
                         '# whatsapp-drafts\n\n> Summary: s.\n\n- note\n')
        self.write_archive([
            {'thread_id': 1, 'timestamp': '2026-09-24T12:00:00.000Z'},
            {'thread_id': 1, 'timestamp': '2026-09-24T16:30:00.000Z'},
        ])
        self.assertTrue(tc.stamp_folded_into(self.paths, '-100111_1',
                                             '-100111_2'))
        source = self.read_brain('-100111_1')
        self.assertTrue(source.startswith(
            '# whatsapp-drafts\n<!-- topic-brain: consolidated='))
        self.assertIn('covers=2026-09-24T16:30:00.000Z', source)
        self.assertIn('folded-into=-100111_2 -->', source)
        self.assertNotIn('consolidated= covers=', source)
        self.assertNotIn('consolidated= ', source)
        self.assertNotIn('covers= ', source)

    # ── FENCE 2 (verifier C1, 2026-11-17): merge lineage breadcrumb ──────────
    # Merging a chat-'0' successor row deletes the very row remap_dead_destination
    # / successorForDeadTopic resolve old keys through; the surviving target must
    # carry the breadcrumb forward. Telegram-scope merges never touch the entry.

    def direct_merge(self, source_key, target_key, source_name, target_name,
                     registry):
        merge = {'source': source_key, 'target': target_key,
                 'source_name': source_name, 'source_turns': 1,
                 'target_name': target_name}
        return tc.merge_topic(merge, registry, self.paths['topic_names'],
                              self.paths, '2026-11-17', now_utc())

    def test_merge_of_chat0_successor_row_leaves_lineage_breadcrumb(self):
        self.write_registry({
            '0': {
                '10': {'name': 'farm-fencing', 'description': 'successor',
                       'channel': 'pwa', 'area_id': '-1000000000000_20679'},
                '11': {'name': 'farm-security', 'description': 'home',
                       'channel': 'pwa'},
            },
        })
        self.write_brain('0_10', '# farm-fencing\n\n- Note one\n')
        self.write_brain('0_11', '# farm-security\n\n- Note two\n')
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            registry = json.load(f)
        result = self.direct_merge('0_10', '0_11', 'farm-fencing',
                                   'farm-security', registry)
        self.assertTrue(result['ok'], result.get('error'))
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            after = json.load(f)
        self.assertNotIn('10', after['0'])
        self.assertEqual(after['0']['11'].get('lineage'),
                         {'parent': '0_10', 'splitAt': now_utc().isoformat()})

    def test_merge_into_breadcrumb_target_chains_without_clobbering(self):
        existing_split = '2026-11-16T10:00:00Z'
        self.write_registry({
            '0': {
                '11': {'name': 'farm-security', 'channel': 'pwa',
                       'lineage': {'parent': '0_10',
                                   'splitAt': existing_split}},
                '12': {'name': 'farm-access', 'channel': 'pwa'},
            },
        })
        self.write_brain('0_11', '# farm-security\n\n- Note two\n')
        self.write_brain('0_12', '# farm-access\n\n- Note three\n')
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            registry = json.load(f)
        result = self.direct_merge('0_12', '0_11', 'farm-access',
                                   'farm-security', registry)
        self.assertTrue(result['ok'], result.get('error'))
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            after = json.load(f)
        self.assertNotIn('12', after['0'])
        entry = after['0']['11']
        # The existing parent is NEVER overwritten; the new breadcrumb rides
        # lineage_chain.
        self.assertEqual(entry.get('lineage'),
                         {'parent': '0_10', 'splitAt': existing_split})
        self.assertEqual(entry.get('lineage_chain'),
                         [{'parent': '0_12',
                           'splitAt': now_utc().isoformat()}])

    def test_telegram_scope_merge_leaves_entry_untouched(self):
        self.write_registry({
            '-100222': {
                '1': {'name': 'old-telegram-topic', 'channel': 'telegram'},
                '2': {'name': 'other-telegram-topic', 'channel': 'telegram'},
            },
        })
        self.write_brain('-100222_1', '# old-telegram-topic\n\n- Note\n')
        self.write_brain('-100222_2', '# other-telegram-topic\n\n- Note\n')
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            registry = json.load(f)
        result = self.direct_merge('-100222_1', '-100222_2',
                                   'old-telegram-topic',
                                   'other-telegram-topic', registry)
        self.assertTrue(result['ok'], result.get('error'))
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            after = json.load(f)
        self.assertNotIn('1', after['-100222'])
        self.assertNotIn('lineage', after['-100222']['2'])
        self.assertNotIn('lineage_chain', after['-100222']['2'])


class FoldDeadChannelFenceTests(TopicConsolidationTestBase):
    """FENCE 1 (verifier finding C1, 2026-11-17): the fold pass must never
    un-hide nor fold into a §1-dead-channel row (the 2026-11-16 re-home wave
    marked the old telegram rows hidden). With a live chat-'0' successor the
    fold redirects to the successor; without one it skips with an audit note.
    Drives the REAL run_taxonomy_pass over a bucket turn, like the incident."""

    def fence_registry(self, with_successor=True):
        chat0 = {'0': {'name': 'Inbox', 'kind': 'ops'}}
        if with_successor:
            chat0['5'] = {'name': 'Fencing Supply Depot', 'channel': 'pwa',
                          'area_id': '-1000000000000_20679'}
        return {
            '0': chat0,
            '-1000000000000': {
                '20679': {'name': 'Alpine Trekking Group',
                          'channel': 'telegram', 'hidden': True},
            },
        }

    def run_fold(self, registry, dry=False):
        self.write_registry(registry)
        self.write_archive([
            {'thread_id': 0, 'role': 'user', 'message_id': 501,
             'timestamp': iso(NOW - timedelta(hours=2)),
             'text': 'alpine trekking plans today'},
        ])
        return tc.run_taxonomy_pass(self.paths, registry,
                                    tc.read_topics_config(self.pa_home),
                                    NOW, dry_run=dry, census={})

    def load_registry(self):
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            return json.load(f)

    def dead_brain_path(self):
        return os.path.join(self.paths['topic_brains_dir'],
                            '-1000000000000_20679', 'BRAIN.md')

    def test_fold_redirects_to_successor_and_never_unhides_dead_row(self):
        result = self.run_fold(self.fence_registry())
        dead = self.load_registry()['-1000000000000']['20679']
        self.assertTrue(dead.get('hidden') is True,
                        'dead-channel row was un-hidden by the fold pass')
        folds = [d for d in result['decisions']
                 if d['action'] == 'topic-folded']
        self.assertEqual(len(folds), 1)
        self.assertEqual(folds[0]['to'], '0_5')
        self.assertNotIn('area-unhidden',
                         [d['action'] for d in result['decisions']])
        self.assertIn('## Filed from Inbox (', self.read_brain('0_5'))
        self.assertFalse(os.path.exists(self.dead_brain_path()))

    def test_fold_without_successor_skips_with_audit_note(self):
        result = self.run_fold(self.fence_registry(with_successor=False))
        dead = self.load_registry()['-1000000000000']['20679']
        self.assertTrue(dead.get('hidden') is True,
                        'dead-channel row was un-hidden by the fold pass')
        self.assertEqual([d for d in result['decisions']
                          if d['action'] == 'topic-folded'], [])
        actions = [r['action'] for r in tc.read_audit_rows(self.paths)]
        self.assertIn('skipped-dead-channel-fold', actions)
        self.assertFalse(os.path.exists(self.dead_brain_path()))

    def test_dead_channel_classification_and_successor_lookup_arms(self):
        """§1 pin for the sync twin: lookup ORDER (area_id → newest-splitAt
        lineage.parent → case-insensitive name) and the classification edges.
        Twin consumers: route_task.remap_dead_destination +
        voice-inbox-fallback.ts successorForDeadTopic — edited only together."""
        dead = '-1000000000000_20679'
        reg = {
            '0': {
                '7': {'name': 'alpine trekking GROUP', 'channel': 'pwa'},
                '8': {'name': 'Other', 'channel': 'pwa',
                      'lineage': {'parent': dead,
                                  'splitAt': '2026-11-16T10:00:00+00:00'}},
                '9': {'name': 'Other', 'channel': 'pwa',
                      'lineage': {'parent': dead,
                                  'splitAt': '2026-11-17T09:00:00+00:00'}},
                '11': {'name': 'Hider', 'channel': 'pwa', 'hidden': True,
                       'area_id': dead},
            },
            '-1000000000000': {
                '20679': {'name': 'Alpine Trekking Group',
                          'channel': 'telegram', 'hidden': True},
            },
        }
        # Newest splitAt wins the lineage arm (area_id arm absent here — 11
        # is hidden and hidden successors are ineligible).
        self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_9')
        # area_id arm wins outright when the carrier is not hidden.
        reg['0']['8'].pop('lineage')
        reg['0']['9'].pop('lineage')
        self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_7')
        # Name arm: no area_id/lineage successor — the same-named live row
        # (case-insensitive); the HIDDEN same-named row 11 stays ineligible
        # even though it carries the area_id link.
        reg['0'].pop('7')
        self.assertIsNone(tc.successor_for_dead_topic(reg, dead))
        reg['0']['12'] = {'name': 'ALPINE TREKKING GROUP', 'channel': 'pwa'}
        self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_12')
        # chat-'0' rows are never dead; absent channel on a non-zero scope
        # classifies telegram (dead); explicit 'pwa' unhidden is never dead.
        self.assertFalse(tc.dead_channel_row('0', {'name': 'X',
                                                   'hidden': True}))
        self.assertTrue(tc.dead_channel_row('-1000000000000',
                                            {'name': 'X'}))
        self.assertFalse(tc.dead_channel_row('-1000000000000',
                                             {'name': 'X', 'channel': 'pwa'}))

    def test_merged_into_arm_pins(self):
        """§2.1 arm 0 (lane librarian wave, 2026-11-18): the dead row's own
        merged_into — when it is a str matching ^0_\\d+$ that is not the dead
        key and names an EXISTING non-hidden chat-'0' row — outranks the
        mechanical arms; missing, malformed, self-referencing, absent-target
        and hidden-target values fall through to (a)/(b)/(c) (tolerant by
        construction, never raises)."""
        dead = '-1000000000000_20679'

        def base():
            return {
                '0': {
                    '7': {'name': 'Alpine Trekking Group', 'channel': 'pwa'},
                    '9': {'name': 'Other', 'channel': 'pwa',
                          'area_id': dead},
                },
                '-1000000000000': {
                    '20679': {'name': 'Alpine Trekking Group',
                              'channel': 'telegram', 'hidden': True},
                },
            }

        # Arm 0 wins outright over the area_id link.
        reg = base()
        reg['-1000000000000']['20679']['merged_into'] = '0_7'
        self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_7')
        # A hidden merged-into target is ineligible — falls through to area_id.
        reg = base()
        reg['0']['7']['hidden'] = True
        reg['-1000000000000']['20679']['merged_into'] = '0_7'
        self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_9')
        # Malformed, self-referencing, absent-target and non-str values all
        # fall through to the mechanical arms.
        for junk in ('not-a-key', dead, '0_42', 12345):
            reg = base()
            reg['-1000000000000']['20679']['merged_into'] = junk
            self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_9',
                             f'junk merged_into {junk!r} must fall through')
        # Field absent: the legacy mechanical order is unchanged.
        reg = base()
        self.assertEqual(tc.successor_for_dead_topic(reg, dead)[0], '0_9')

    def test_live_hidden_area_still_folds_and_unhides(self):
        """The un-hide FEATURE survives the fence: a hidden chat-'0' pwa row
        is never dead — the fold files the pointer, un-hides and audits
        exactly as before (the post-rehome replacement for the old
        telegram-scoped un-hide fixtures in test_topic_taxonomy.py)."""
        registry = {
            '0': {
                '0': {'name': 'Inbox', 'kind': 'ops'},
                '6': {'name': 'Alpine Trekking Group', 'channel': 'pwa',
                      'hidden': True},
            },
        }
        result = self.run_fold(registry)
        live = self.load_registry()['0']['6']
        self.assertNotIn('hidden', live)
        folds = [d for d in result['decisions']
                 if d['action'] == 'topic-folded']
        self.assertEqual(len(folds), 1)
        self.assertEqual(folds[0]['to'], '0_6')
        self.assertIn('area-unhidden',
                      [d['action'] for d in result['decisions']])
        self.assertIn('## Filed from Inbox (', self.read_brain('0_6'))


class RegistryLockTests(TopicConsolidationTestBase):
    """Channel wave W1 (2026-09-25): every registry write runs under
    topic_registry_lock — a live holder fails the write loudly, a stale
    holder's dir is stolen, and the fresh load inside the lock preserves a
    concurrent writer's entry."""

    def load_registry(self):
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            return json.load(f)

    def test_held_lock_fails_the_write_loudly(self):
        """A live lock holder makes update_registry_locked raise RuntimeError
        (never silently clobber); the registry file stays untouched."""
        self.write_registry(REGISTRY)
        lock_dir = self.paths['topic_names'] + '.lock'
        os.mkdir(lock_dir)
        try:
            with self.assertRaises(RuntimeError) as ctx:
                tc.update_registry_locked(
                    self.paths['topic_names'],
                    lambda fresh: fresh.get('-100111', {}).pop('1', None))
        finally:
            os.rmdir(lock_dir)
        self.assertIn('locked', str(ctx.exception))
        self.assertIn('1', self.load_registry()['-100111'])

    def test_stale_lock_is_stolen_and_the_write_lands(self):
        """A lock dir older than the stale window is a dead holder's leftover:
        the write steals it, applies, and releases."""
        self.write_registry(REGISTRY)
        lock_dir = self.paths['topic_names'] + '.lock'
        os.mkdir(lock_dir)
        aged = time.time() - (tc.TOPIC_REGISTRY_LOCK_STALE_MS / 1000) - 5
        os.utime(lock_dir, (aged, aged))
        tc.update_registry_locked(
            self.paths['topic_names'],
            lambda fresh: fresh.get('-100111', {}).pop('1', None))
        self.assertNotIn('1', self.load_registry()['-100111'])
        self.assertFalse(os.path.exists(lock_dir))

    def test_fresh_load_inside_lock_preserves_foreign_entries(self):
        """A writer that added an entry AFTER the caller's in-memory snapshot
        survives — the locked write merges onto the CURRENT file, never the
        stale snapshot (the resurrection race this lock exists to kill)."""
        self.write_registry({'-100111': {'1': {'name': 'a'}, '2': {'name': 'b'}}})
        stale_snapshot = {'-100111': {'1': {'name': 'a'}, '2': {'name': 'b'}}}
        # Foreign writer lands between the snapshot and the locked update.
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            live = json.load(f)
        live['-100111']['9'] = {'name': 'foreign-new'}
        with open(self.paths['topic_names'], 'w', encoding='utf-8') as f:
            json.dump(live, f)
        # The caller's remove-only delta applies to the FRESH file — the
        # foreign '9' entry must still be there afterwards.
        del stale_snapshot['-100111']['1']
        written = tc.update_registry_locked(
            self.paths['topic_names'],
            lambda fresh: fresh.get('-100111', {}).pop('1', None))
        self.assertIn('9', written['-100111'])
        self.assertNotIn('1', written['-100111'])
        self.assertIn('2', written['-100111'])


class PhaseDPwaLaneThreadsTest(unittest.TestCase):
    """Phase D (unified routing brain, WP-D4b): ``has_active_records`` reads a
    pwa lane key's thread store from the voice-inbox engine's own root
    (voice-inbox/lane-threads/) instead of the telegram topics' root."""

    def test_phase_d_pwa_lane_threads_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = tc.resolve_paths(tmp)
            os.makedirs(os.path.join(tmp, 'voice-inbox', 'lane-threads'))
            with open(os.path.join(tmp, 'voice-inbox', 'lane-threads', '0_5.json'), 'w', encoding='utf-8') as f:
                json.dump({"t-1": {"id": "t-1", "status": "queued"}}, f)
            self.assertEqual(tc.has_active_records('0_5', paths), 'live orchestrator thread t-1 (queued)')
            self.assertIsNone(tc.has_active_records('-1001234567890_5001', paths))

    def test_telegram_key_still_reads_the_telegram_root(self):
        """The `0_<n>` guard must be NARROW: a telegram key whose record exists
        under topic-threads/ is still found there. Without a file on the
        telegram side the first case's `is None` passes for either root, so it
        cannot tell a correct guard from an over-broad one (mutant-proven:
        `re.fullmatch(r'.*', topic_key)` leaves the first case green)."""
        with tempfile.TemporaryDirectory() as tmp:
            paths = tc.resolve_paths(tmp)
            os.makedirs(os.path.join(tmp, 'topic-threads'))
            with open(os.path.join(tmp, 'topic-threads', '-1001234567890_5002.json'), 'w', encoding='utf-8') as f:
                json.dump({"t-7": {"id": "t-7", "status": "running"}}, f)
            self.assertEqual(tc.has_active_records('-1001234567890_5002', paths),
                             'live orchestrator thread t-7 (running)')




# ---------------------------------------------------------------------------
# Unified routing brain phase D (WP-D21, spec §4.25 / PLAN §2.9): per-name
# PWA lanes adopt an area identity; the run() summary carries the stamps.
# ---------------------------------------------------------------------------

AD1_REGISTRY = {
    "-1001234567890": {"5": {"name": "Shopping", "seed_id": "shopping"}},
    "0": {"0": {"name": "Inbox", "kind": "ops"}, "3": {"name": "shopping "}},
}


def test_ad1_pwa_lane_adopts_single_name_match_area():
    import copy
    registry = copy.deepcopy(AD1_REGISTRY)
    stamped = tc.adopt_pwa_lane_areas(registry)
    assert stamped == [{'key': '0_3', 'area_id': 'shopping',
                        'matched': '-1001234567890_5'}]
    assert registry['0']['3']['area_id'] == 'shopping'
    assert 'area_id' not in registry['0']['0']


def test_ad2_ambiguous_name_match_stamps_nothing():
    registry = {
        "-1001234567890": {"5": {"name": "Farm"}},
        "-1000000000000": {"2": {"name": "Farm"}},
        "0": {"0": {"name": "Inbox", "kind": "ops"}, "7": {"name": "Farm"}},
    }
    assert tc.adopt_pwa_lane_areas(registry) == []
    assert 'area_id' not in registry['0']['7']


def test_ad3_ops_hidden_and_already_stamped_lanes_are_skipped():
    registry = {
        "-1001234567890": {"5": {"name": "Alpha"}},
        "0": {"0": {"name": "Inbox", "kind": "ops"},
              "1": {"name": "Alpha", "area_id": "x"},
              "2": {"name": "Alpha", "hidden": True},
              "3": {"name": "Alpha", "kind": "ops"}},
    }
    assert tc.adopt_pwa_lane_areas(registry) == []
    assert registry['0']['1']['area_id'] == 'x'
    assert 'area_id' not in registry['0']['2']


def test_ad4_run_adopts_once_then_idempotent(tmp_path):
    import io
    from unittest.mock import patch
    pa_home = tmp_path / 'pa'
    pa_home.mkdir()
    paths = tc.resolve_paths(str(pa_home))
    os.makedirs(os.path.dirname(paths['topic_names']), exist_ok=True)
    with open(paths['topic_names'], 'w', encoding='utf-8') as f:
        f.write(json.dumps(AD1_REGISTRY))
    open(paths['conversation_history'], 'w', encoding='utf-8').close()
    buf = io.StringIO()
    with patch('sys.stdout', buf):
        rc = tc.run(pa_home=str(pa_home), dry_run=False)
    assert rc == 0
    lines = [l for l in buf.getvalue().splitlines()
             if l.startswith('TOPIC_CONSOLIDATION_RESULT: ')]
    assert len(lines) == 1
    summary = json.loads(lines[0].split(': ', 1)[1])
    assert len(summary['pwa_area_adoption']) == 1
    assert summary['pwa_area_adoption'][0]['key'] == '0_3'
    with open(paths['topic_names'], encoding='utf-8') as f:
        registry = json.load(f)
    assert registry['0']['3']['area_id'] == 'shopping'
    # A second run adopts nothing (the lane already carries its area_id).
    buf2 = io.StringIO()
    with patch('sys.stdout', buf2):
        rc2 = tc.run(pa_home=str(pa_home), dry_run=False)
    assert rc2 == 0
    lines2 = [l for l in buf2.getvalue().splitlines()
              if l.startswith('TOPIC_CONSOLIDATION_RESULT: ')]
    summary2 = json.loads(lines2[0].split(': ', 1)[1])
    assert summary2['pwa_area_adoption'] == []


class RetireGuardTests(TopicConsolidationTestBase):
    """A3: retire decision is refused when the topic has live records."""

    def setUp(self):
        super().setUp()
        self._saved_modules = {}
        self._saved_env = {}
        self._saved_modules['mint_pwa_lane'] = tc.mint_pwa_lane
        tc.mint_pwa_lane = _fake_mint(self.paths['topic_names'])

    def tearDown(self):
        for name, value in self._saved_modules.items():
            setattr(tc, name, value)
        for var, value in self._saved_env.items():
            if value is not None:
                os.environ[var] = value
            else:
                os.environ.pop(var, None)
        super().tearDown()

    def write_state(self, observed: dict):
        tc.save_taxonomy_state(self.paths, observed)

    def set_ledger_stub(self, convos_by_key: dict):
        """convos_by_key: topic key -> [(conversation_id, text), ...]."""
        self._saved_modules['ledger_area_conversations'] = \
            tc.ledger_area_conversations

        def stub(pa_home, topic_key, window_days, now_utc,
                 _data=convos_by_key):
            return list(_data.get(topic_key, []))
        tc.ledger_area_conversations = stub

    def load_registry(self):
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            return json.load(f)

    def read_audit_rows(self):
        return tc.read_audit_rows(self.paths)

    def run_pass(self, registry, now=NOW, census=None, dry=False):
        if registry and all(isinstance(v, dict) and 'name' in v
                            for v in registry.values()):
            registry = {CHAT: registry}
        return tc.run_taxonomy_pass(self.paths, registry, self.cfg(), now,
                                    dry_run=dry, census=census or {})

    def cfg(self):
        return tc.read_topics_config(self.pa_home)

    def test_retire_refused_when_live_records(self):
        # Set up a topic that would be eligible for retirement (old, no traffic)
        # but has a live orchestrator thread
        registry = {'-100111': {
            '0': {'name': 'general-knowledge'},
            '10': {'name': 'Old Topic', 'description': 'old'},
            '5': {'name': 'Health', 'description': 'health filler'},
            '6': {'name': 'Travel', 'description': 'travel filler'},
            '7': {'name': 'Equipment', 'description': 'equipment filler'},
        }}
        self.write_registry(registry)
        # Brain exists but is old (age > retire_days)
        self.write_brain('-100111_10', '# Old Topic\n\n- note\n')
        aged = (NOW - timedelta(days=100)).timestamp()
        brain_path = os.path.join(self.paths['topic_brains_dir'], '-100111_10', 'BRAIN.md')
        os.utime(brain_path, (aged, aged))
        # Add a live running thread
        self.write_thread_store('-100111_10', {'t-1': {'id': 't-1', 'status': 'running'}})
        # No ledger conversations (retire evidence)
        self.set_ledger_stub({})

        # Preseed cadence: 1 run already observed
        self.write_state({'retire:-100111_10': {'kind': 'retire', 'runs': 1, 'last_seen': iso(NOW - timedelta(days=1))}})

        result = self.run_pass(registry)
        # Should be refused, not decided
        refusals = [r for r in result['refused'] if 'retire' in r.get('reason', '').lower()]
        self.assertEqual(len(refusals), 2, result['refused'])  # retire + the WP-12 rename refusal
        self.assertTrue(any('retire: live records' in r['reason'] for r in refusals), refusals)
        # Registry entry survives
        self.assertIn('10', self.load_registry()['-100111'])

    def test_retire_refused_when_queued_thread(self):
        registry = {'-100111': {
            '0': {'name': 'general-knowledge'},
            '10': {'name': 'Old Topic'},
            '5': {'name': 'Health'}, '6': {'name': 'Travel'}, '7': {'name': 'Equipment'},
        }}
        self.write_registry(registry)
        self.write_brain('-100111_10', '# Old Topic\n\n- note\n')
        aged = (NOW - timedelta(days=100)).timestamp()
        brain_path = os.path.join(self.paths['topic_brains_dir'], '-100111_10', 'BRAIN.md')
        os.utime(brain_path, (aged, aged))
        self.write_thread_store('-100111_10', {'t-1': {'id': 't-1', 'status': 'queued'}})
        self.set_ledger_stub({})
        self.write_state({'retire:-100111_10': {'kind': 'retire', 'runs': 1, 'last_seen': iso(NOW - timedelta(days=1))}})

        result = self.run_pass(registry)
        refusals = [r for r in result['refused'] if 'retire' in r.get('reason', '').lower()]
        self.assertTrue(any('retire:' in r['reason'] for r in refusals), refusals)
        self.assertTrue(any('WP-12 retired the forum-topic rename arm' in r['reason'] for r in refusals),
                        'WP-12: the rename arm refuses alongside the retire gate')
        self.assertTrue(any('retire: live records' in r['reason'] for r in refusals), refusals)
        self.assertIn('10', self.load_registry()['-100111'])

    def test_retire_refused_when_inflight_task(self):
        registry = {'-100111': {
            '0': {'name': 'general-knowledge'},
            '10': {'name': 'Old Topic'},
            '5': {'name': 'Health'}, '6': {'name': 'Travel'}, '7': {'name': 'Equipment'},
        }}
        self.write_registry(registry)
        self.write_brain('-100111_10', '# Old Topic\n\n- note\n')
        aged = (NOW - timedelta(days=100)).timestamp()
        brain_path = os.path.join(self.paths['topic_brains_dir'], '-100111_10', 'BRAIN.md')
        os.utime(brain_path, (aged, aged))
        self.write_task_store('-100111_10', [], running=[{'id': 'tt-running'}], suffix='.running.json')
        self.set_ledger_stub({})
        self.write_state({'retire:-100111_10': {'kind': 'retire', 'runs': 1, 'last_seen': iso(NOW - timedelta(days=1))}})

        result = self.run_pass(registry)
        refusals = [r for r in result['refused'] if 'retire' in r.get('reason', '').lower()]
        self.assertTrue(any('retire:' in r['reason'] for r in refusals), refusals)
        self.assertTrue(any('WP-12 retired the forum-topic rename arm' in r['reason'] for r in refusals),
                        'WP-12: the rename arm refuses alongside the retire gate')
        self.assertTrue(any('retire: live records' in r['reason'] for r in refusals), refusals)
        self.assertIn('10', self.load_registry()['-100111'])

    def test_retire_refused_when_open_task(self):
        registry = {'-100111': {
            '0': {'name': 'general-knowledge'},
            '10': {'name': 'Old Topic'},
            '5': {'name': 'Health'}, '6': {'name': 'Travel'}, '7': {'name': 'Equipment'},
        }}
        self.write_registry(registry)
        self.write_brain('-100111_10', '# Old Topic\n\n- note\n')
        aged = (NOW - timedelta(days=100)).timestamp()
        brain_path = os.path.join(self.paths['topic_brains_dir'], '-100111_10', 'BRAIN.md')
        os.utime(brain_path, (aged, aged))
        self.write_task_store('-100111_10', [{'id': 'tt-open'}])
        self.set_ledger_stub({})
        self.write_state({'retire:-100111_10': {'kind': 'retire', 'runs': 1, 'last_seen': iso(NOW - timedelta(days=1))}})

        result = self.run_pass(registry)
        refusals = [r for r in result['refused'] if 'retire' in r.get('reason', '').lower()]
        self.assertTrue(any('retire:' in r['reason'] for r in refusals), refusals)
        self.assertTrue(any('WP-12 retired the forum-topic rename arm' in r['reason'] for r in refusals),
                        'WP-12: the rename arm refuses alongside the retire gate')
        self.assertTrue(any('retire: live records' in r['reason'] for r in refusals), refusals)
        self.assertIn('10', self.load_registry()['-100111'])

    def test_retire_allowed_when_quiet(self):
        """Control: retire proceeds when no live records."""
        registry = {'-100111': {
            '0': {'name': 'general-knowledge'},
            '10': {'name': 'Old Topic'},
            '5': {'name': 'Health'}, '6': {'name': 'Travel'}, '7': {'name': 'Equipment'},
        }}
        self.write_registry(registry)
        self.write_brain('-100111_10', '# Old Topic\n\n- note\n')
        aged = (NOW - timedelta(days=100)).timestamp()
        brain_path = os.path.join(self.paths['topic_brains_dir'], '-100111_10', 'BRAIN.md')
        os.utime(brain_path, (aged, aged))
        # No thread store, no task store
        self.set_ledger_stub({})
        self.write_state({'retire:-100111_10': {'kind': 'retire', 'runs': 1, 'last_seen': iso(NOW - timedelta(days=1))}})

        result = self.run_pass(registry)
        retired = [d for d in result['decisions'] if d['action'] == 'area-retired']
        self.assertEqual(len(retired), 1)
        self.assertNotIn('10', self.load_registry()['-100111'])


class _OsStandIn:
    """`os` with a chosen name and mkdir. Patching the real os.name would leak
    into every other module in the process."""

    def __init__(self, name, mkdir):
        self.name = name
        self.mkdir = mkdir

    def __getattr__(self, attr):
        return getattr(os, attr)


class DirLockRefusedMkdirTests(unittest.TestCase):
    """Both mkdir locks when mkdir answers access-denied instead of "exists"."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix='tc-lock-')
        self.addCleanup(shutil.rmtree, self.test_dir, ignore_errors=True)
        self.registry = os.path.join(self.test_dir, 'telegram-topic-names.json')
        self.lock = os.path.join(self.test_dir, 'queue.json.lock')
        self.calls = []
        self.sleeps = []

    def patch_os(self, name, denials):
        """Deny the first `denials` mkdirs, then delegate. The script does the
        mkdir and the shared helper reads `os.name`, so both see the stand-in."""
        def mkdir(path, *args, **kwargs):
            self.calls.append(path)
            if len(self.calls) <= denials:
                raise PermissionError(13, 'Access is denied')
            return os.mkdir(path, *args, **kwargs)

        stand_in = _OsStandIn(name, mkdir)
        for target, attr, value in ((tc, 'os', stand_in),
                                    (dir_lock_refusal, 'os', stand_in),
                                    (time, 'sleep', self.sleeps.append)):
            patcher = mock.patch.object(target, attr, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_registry_lock_waits_out_windows_access_denied(self):
        self.patch_os('nt', 1)
        lock = self.registry + '.lock'
        with tc.topic_registry_lock(self.registry):
            self.assertTrue(os.path.isdir(lock), 'must hold the mkdir lock inside the context')
        self.assertFalse(os.path.exists(lock), 'release must remove the lock directory')
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(len(self.sleeps), 1, 'a denied mkdir must back off before retrying')

    def test_registry_lock_fails_loudly_when_access_denied_persists(self):
        self.patch_os('nt', 1000)
        with self.assertRaisesRegex(RuntimeError, 'locked by another writer'):
            with tc.topic_registry_lock(self.registry):
                self.fail('must never run unlocked')
        self.assertEqual(len(self.calls), tc.TOPIC_REGISTRY_LOCK_RETRIES + 1)

    def test_registry_lock_permission_error_propagates_off_windows(self):
        self.patch_os('posix', 1000)
        with self.assertRaises(PermissionError):
            with tc.topic_registry_lock(self.registry):
                self.fail('must never run unlocked')
        self.assertEqual(len(self.calls), 1)

    def test_tasks_lock_waits_out_windows_access_denied(self):
        self.patch_os('nt', 1)
        self.assertTrue(tc._acquire_topic_tasks_lock(self.lock))
        self.assertTrue(os.path.isdir(self.lock))
        tc._release_topic_tasks_lock(self.lock)
        self.assertFalse(os.path.exists(self.lock))
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(len(self.sleeps), 1, 'a denied mkdir must back off before retrying')

    def test_tasks_lock_gives_up_when_access_denied_persists(self):
        self.patch_os('nt', 1000)
        self.assertFalse(tc._acquire_topic_tasks_lock(self.lock))
        self.assertEqual(len(self.calls), 5)

    def test_tasks_lock_permission_error_propagates_off_windows(self):
        self.patch_os('posix', 1000)
        with self.assertRaises(PermissionError):
            tc._acquire_topic_tasks_lock(self.lock)
        self.assertEqual(len(self.calls), 1)


if __name__ == '__main__':
    unittest.main()
