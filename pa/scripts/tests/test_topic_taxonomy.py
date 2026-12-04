#!/usr/bin/env python3
"""Tests for the fixed-taxonomy engine (phase-4 WP-D, spec 2026-09-26 §4.7).

The T1-T9 witnesses are the heart of this suite: they pin the oscillation
locks (reversal guard keyed on LINEAGE, never names), the cap/cooldown/
immunity cadence and the migration/undo contract. Fixtures seed every time
window relative to NOW (module import time, Date.now()-relative — absolute
dates are time bombs). Evidence seams (ledger reader, Telegram API) are
monkeypatched; registry, audit and brains are real files in a temp PA_HOME.
"""

import json
import os
import sys
import tempfile
import pathlib
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import topic_consolidation as tc  # noqa: E402

# Date.now()-relative anchor: every fixture window is computed from this.
NOW = datetime.now(timezone.utc).replace(microsecond=0)

CHAT = '-100111'
A = f'{CHAT}_10'   # Alpha Area
B = f'{CHAT}_20'   # Beta Area


def iso(dt: datetime) -> str:
    return dt.isoformat()


def days_ago(n: float) -> datetime:
    return NOW - timedelta(days=n)


class TaxonomyTestBase(unittest.TestCase):
    """PA_HOME-scoped fixtures; ledger + Telegram seams stubbed."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix='tax-test-')
        self.pa_home = os.path.join(self.test_dir, 'pa')
        os.makedirs(self.pa_home, exist_ok=True)
        self.paths = tc.resolve_paths(self.pa_home)
        self.prev_pa_home = os.environ.get('PA_HOME')
        os.environ['PA_HOME'] = self.pa_home
        self._saved_modules = {}
        self._saved_env = {}

    def tearDown(self):
        for name, value in self._saved_modules.items():
            setattr(tc, name, value)
        for var, value in self._saved_env.items():
            if value is not None:
                os.environ[var] = value
        if self.prev_pa_home is not None:
            os.environ['PA_HOME'] = self.prev_pa_home
        else:
            del os.environ['PA_HOME']

    # ── fixture builders ─────────────────────────────────────────────────

    def write_registry(self, threads: dict, chat: str = CHAT):
        path = self.paths['topic_names']
        os.makedirs(os.path.dirname(path), exist_ok=True)
        # Full registry ({chat: {thread: entry}}) vs bare threads: chat blocks
        # never carry a top-level 'name' — CHAT-as-a-key or any nameless dict
        # value means the caller handed us a full registry (the post-rehome
        # live shape lives in chat '0', not under CHAT).
        if all(isinstance(v, dict) for v in threads.values()) and \
                (CHAT in threads or
                 any('name' not in v for v in threads.values())):
            data = threads
        else:
            data = {chat: threads}
        with open(path, 'w', encoding='utf-8') as f:
            f.write(json.dumps(data))

    def base_registry(self, extra=None):
        threads = {
            '0': {'name': 'General'},
            '10': {'name': 'Alpha Area', 'description': 'alpha'},
            '20': {'name': 'Beta Area', 'description': 'beta'},
        }
        if extra:
            threads.update(extra)
        return threads

    def load_registry(self):
        with open(self.paths['topic_names'], encoding='utf-8') as f:
            return json.load(f)

    def write_brain(self, topic_key: str, content: str):
        brain_dir = os.path.join(self.paths['topic_brains_dir'], topic_key)
        os.makedirs(brain_dir, exist_ok=True)
        with open(os.path.join(brain_dir, 'BRAIN.md'), 'w', encoding='utf-8') as f:
            f.write(content)

    def read_brain(self, topic_key: str) -> str:
        with open(os.path.join(self.paths['topic_brains_dir'], topic_key, 'BRAIN.md'),
                  encoding='utf-8') as f:
            return f.read()

    def write_audit_row(self, row: dict):
        tc.append_audit_entry(self.paths, row)

    def read_audit_rows(self):
        return tc.read_audit_rows(self.paths)

    def write_archive(self, turns):
        with open(self.paths['conversation_history'], 'w', encoding='utf-8') as f:
            for t in turns:
                f.write(json.dumps(t) + '\n')

    def write_config(self, text: str):
        with open(os.path.join(self.pa_home, 'config.yaml'), 'w',
                  encoding='utf-8', newline='\n') as f:
            f.write(text)

    def cfg(self):
        return tc.read_topics_config(self.pa_home)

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

    def stub_api(self):
        # WP-6: lane mints go through tc.mint_pwa_lane (pa's mint spine); the
        # fake inserts the pwa row at the next '0' seq of the test registry.
        self._saved_modules['mint_pwa_lane'] = tc.mint_pwa_lane
        fake = _fake_mint(self.paths['topic_names'])
        tc.mint_pwa_lane = fake
        self.created = fake.calls

    def run_pass(self, registry, now=NOW, census=None, dry=False):
        # Accept either a bare {thread: entry} dict or a full registry
        # ({chat: {thread: entry}}): an entry carries 'name' at the top
        # level, a chat block never does.
        if registry and all(isinstance(v, dict) and 'name' in v
                            for v in registry.values()):
            registry = {CHAT: registry}
        return tc.run_taxonomy_pass(self.paths, registry, self.cfg(), now,
                                    dry_run=dry, census=census or {})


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


def split_row_fixture(from_key=A, to_key=B, ts=None, tokens=('gamma', 'delta'),
                      ref_id='s-split0000000', names=None, immune_days=30):
    ts = ts if ts is not None else days_ago(89)
    return {
        'ts': iso(ts), 'kind': 'taxonomy', 'action': 'area-split',
        'decision': 'split', 'from': from_key, 'to': to_key,
        'lineage': {'parent': from_key, 'splitAt': iso(ts)},
        'tokens': list(tokens), 'evidence': {'runs': 2}, 'refId': ref_id,
        'immuneUntil': iso(ts + timedelta(days=immune_days))
                       if immune_days is not None else None,
        'undoableUntil': None, 'reason': 'fixture split',
        'names': names or {'from': 'Alpha Area', 'to': 'Beta Area'},
    }


MERGE_CONVOS = {
    # containment(B's union in A's union) = 3/4 — inseparable conversation
    # sets (merge evidence), while the registry names share no tokens.
    A: [('c1', 'shared common topic alpha extra'),
        ('c2', 'shared common topic second extra')],
    B: [('c3', 'shared common topic third extra')],
}


class ConfigScannerTests(TaxonomyTestBase):
    def test_absent_block_means_all_defaults(self):
        cfg = self.cfg()
        self.assertEqual(cfg, {**tc.TOPICS_DEFAULTS, 'hidden_areas': []})

    def test_full_block_parsed_with_comments_and_quotes(self):
        self.write_config(
            'workers:\n'
            '  quick: claude\n'
            'topics:  # the fixed taxonomy\n'
            '  mint_policy: "open"\n'
            '  hidden_areas:\n'
            '    - pets\n'
            '    - "!leisure-hobbies"\n'
            '  consolidation:\n'
            '    add_min_conversations: 7   # denser bar\n'
            '    merge_overlap: 0.7\n'
            '    cooldown_days: 3\n'
            'other:\n'
            '  key: 1\n')
        cfg = self.cfg()
        self.assertEqual(cfg['mint_policy'], 'open')
        self.assertEqual(cfg['hidden_areas'], ['pets', '!leisure-hobbies'])
        self.assertEqual(cfg['add_min_conversations'], 7)
        self.assertAlmostEqual(cfg['merge_overlap'], 0.7)
        self.assertEqual(cfg['cooldown_days'], 3)
        self.assertEqual(cfg['reversal_guard_days'], 90)  # untouched default

    def test_invalid_values_warn_and_default(self):
        import io
        from unittest.mock import patch
        self.write_config(
            'topics:\n'
            '  mint_policy: bogus\n'
            '  consolidation:\n'
            '    add_min_conversations: abc\n'
            '    merge_overlap: 0.9\n')
        err = io.StringIO()
        with patch('sys.stderr', err):
            cfg = self.cfg()
        self.assertEqual(cfg['mint_policy'], 'fixed')
        self.assertEqual(cfg['add_min_conversations'], 5)
        self.assertAlmostEqual(cfg['merge_overlap'], 0.9)
        self.assertIn('[WARN]', err.getvalue())
        self.assertIn('mint_policy', err.getvalue())

    def test_missing_file_is_all_defaults(self):
        import shutil
        shutil.rmtree(self.pa_home)
        os.makedirs(self.pa_home, exist_ok=True)
        self.assertEqual(self.cfg()['mint_policy'], 'fixed')


class MatcherTests(TaxonomyTestBase):
    def setUp(self):
        super().setUp()
        self.areas = {
            'c_1': {'name': 'Health', 'seed_id': 'health'},
            'c_2': {'name': 'Food & Cooking', 'seed_id': 'food-cooking'},
            'c_3': {'name': 'Money', 'seed_id': 'money'},
            'c_4': {'name': 'Legal & Admin', 'seed_id': 'legal-admin'},
            'c_5': {'name': 'Shopping', 'seed_id': 'shopping'},
        }

    def test_containment_is_area_tokens_in_conversation(self):
        self.assertEqual(tc.token_containment({'a', 'b'}, {'a', 'b', 'c'}), 1.0)
        self.assertEqual(tc.token_containment({'a', 'b', 'c'}, {'a'}), 1 / 3)

    def test_fold_direction_requires_most_area_tokens(self):
        hit = tc.match_area(
            {'health', 'medical', 'doctor', 'symptoms', 'sleep'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_1')

    def test_pair_rule_diet_food_context_goes_to_food_cooking(self):
        hit = tc.match_area(
            {'diet', 'meal', 'recipe', 'food', 'cooking', 'restaurant'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_2')

    def test_pair_rule_diet_condition_context_stays_health(self):
        hit = tc.match_area(
            {'diet', 'condition', 'symptom', 'medication', 'health',
             'medical', 'doctor', 'sleep'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_1')

    def test_pair_rule_subscription_charge_goes_to_money(self):
        hit = tc.match_area(
            {'subscription', 'charge', 'billed', 'refund', 'card', 'bank',
             'budget', 'bills', 'insurance', 'accounting'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_3')

    def test_pair_rule_subscription_cancel_goes_to_shopping(self):
        hit = tc.match_area(
            {'subscription', 'cancel', 'buy', 'order', 'delivery', 'shopping'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_5')

    def test_pair_rule_tax_filing_legal_vs_amount_money(self):
        hit = tc.match_area(
            {'tax', 'filing', 'notice', 'contract', 'government', 'passport',
             'legal', 'compliance', 'registration'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_4')
        hit = tc.match_area(
            {'tax', 'amount', 'refund', 'paid', 'banking', 'bills', 'budget',
             'card', 'investment', 'insurance', 'accounting'},
            self.areas, self.cfg())
        self.assertEqual(hit[0], 'c_3')

    def test_rank_breaks_residual_ties(self):
        areas = {'c_1': {'name': 'Health', 'seed_id': 'health'},
                 'c_9': {'name': 'Health Mirror'}}  # same tokens, no seed rank
        hit = tc.match_area(
            {'health', 'medical', 'doctor', 'sleep', 'therapy'}, areas,
            self.cfg())
        self.assertEqual(hit[0], 'c_1')

    def test_no_match_below_threshold(self):
        self.assertIsNone(tc.match_area({'health'}, self.areas, self.cfg()))

    def test_route_candidate_truth_table(self):
        self.assertFalse(tc.is_route_candidate_entry({'kind': 'ops'}))
        self.assertFalse(tc.is_route_candidate_entry({'hidden': True}))
        self.assertTrue(tc.is_route_candidate_entry({'name': 'x'}))  # kind absent
        self.assertTrue(tc.is_route_candidate_entry({'kind': 'bucket'}))
        self.assertFalse(tc.is_route_candidate_entry('legacy-string'))


def merge_reversal_fixture(test: TaxonomyTestBase, split_age_days: float):
    """Shared T1/T2/T4 fixture: a prior split A->B recorded `split_age_days`
    ago + merge evidence B->A (A busy, B quiet). Two passes so the cadence
    gate is satisfied on the second."""
    test.write_registry(test.base_registry())
    test.write_brain(A, '# Alpha Area\n\n- alpha note\n')
    test.write_brain(B, '# Beta Area\n\n- beta note\n')
    test.write_audit_row(split_row_fixture(ts=days_ago(split_age_days)))
    test.set_ledger_stub(MERGE_CONVOS)
    census = {10: 9, 20: 1}
    test.run_pass(test.base_registry(), census=census)
    return test.run_pass(test.base_registry(), census=census)


class ReversalGuardWitnessTests(TaxonomyTestBase):
    """T1-T5: the oscillation lock. Keyed on the lineage PAIR (either
    direction) and token overlap — NEVER on names."""

    def test_t1_merge_reversing_recent_split_refused(self):
        result = merge_reversal_fixture(self, split_age_days=89)
        refusals = [r for r in result['refused']
                    if 'reversal-guard' in r['reason']]
        self.assertEqual(len(refusals), 1, result['refused'])
        self.assertIn(A, refusals[0]['reason'])
        self.assertIn(B, refusals[0]['reason'])
        self.assertIn('lineage pair', refusals[0]['reason'])
        # B is still registered — nothing was written.
        self.assertIn('20', self.load_registry()[CHAT])
        self.assertNotIn('Absorbed from', self.read_brain(A))

    def test_t2_same_remerge_at_day_91_allowed(self):
        result = merge_reversal_fixture(self, split_age_days=91)
        self.assertEqual(
            [r for r in result['refused'] if 'reversal-guard' in r['reason']],
            [])
        actions = [row['action'] for row in self.read_audit_rows()]
        self.assertIn('areas-merged', actions)
        # merge_topic internals ran: B removed from the registry, brain absorbed.
        self.assertNotIn('20', self.load_registry()[CHAT])
        self.assertIn('## Absorbed from Beta Area (', self.read_brain(A))
        merged_row = [r for r in self.read_audit_rows()
                      if r['action'] == 'areas-merged'][0]
        self.assertEqual(merged_row['from'], B)
        self.assertEqual(merged_row['to'], A)
        self.assertIsNotNone(merged_row['undoableUntil'])

    def _day91_merge(self):
        """T2's end state, for T3 to continue from."""
        self.write_config('topics:\n'
                          '  consolidation:\n'
                          '    cooldown_days: 1\n')  # isolate the reversal arm
        registry = self.base_registry()
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.write_audit_row(split_row_fixture(ts=days_ago(91)))
        self.set_ledger_stub(MERGE_CONVOS)
        census = {10: 9, 20: 1}
        self.run_pass(registry, census=census)
        self.run_pass(registry, census=census)
        self.assertNotIn('20', self.load_registry()[CHAT])  # merge landed

    def test_t3_resplit_after_expired_record_refused_by_fresh_record(self):
        self._day91_merge()
        # Split evidence for A at day 91+5: big brain + two separable
        # sub-clusters, the largest carrying Beta's tokens.
        self.write_brain(A, '# Alpha Area\n\n' + '- note\n' * 4200)  # > 8192 bytes
        child_convos = [('k1', 'beta area note one')] * 6
        other_convos = [('m1', 'gamma delta items listed')] * 6
        self.set_ledger_stub({A: child_convos + other_convos})
        # two passes: the split's own ≥2-consecutive-runs cadence must fire
        # before the guard is even consulted
        self.run_pass(self.load_registry(), now=NOW + timedelta(days=5))
        result = self.run_pass(self.load_registry(),
                               now=NOW + timedelta(days=5))
        refusals = [r for r in result['refused']
                    if 'reversal-guard' in r['reason']]
        self.assertEqual(len(refusals), 1, result['refused'])
        # The OLD split row (96d) is expired — the refusal comes from the
        # fresh areas-merged record's own 90-day window.
        fresh_ref = [r for r in self.read_audit_rows()
                     if r['action'] == 'areas-merged'][0]['refId']
        self.assertIn(fresh_ref, refusals[0]['reason'])
        # No child was minted.
        threads = self.load_registry()[CHAT]
        self.assertEqual(sorted(threads), ['0', '10'])

    def test_t4_rename_does_not_evade_the_guard(self):
        """THE known-bad witness: a guard keyed on NAMES would match on the
        stored names ('Alpha Area'/'Beta Area') and let this merge through
        once Beta is renamed. The lineage-keyed guard refuses."""
        registry = self.base_registry()
        registry['20']['name'] = 'Beta Renamed'  # renamed after the split
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.write_audit_row(split_row_fixture(
            ts=days_ago(89),
            tokens=['gamma', 'delta'],  # disjoint from both names
            names={'from': 'Alpha Area', 'to': 'Beta Area'}))
        convos = {
            A: [('c1', 'shared common topic alpha extra'),
                ('c2', 'shared common topic second extra')],
            B: [('c3', 'shared common topic third extra')],
        }
        self.set_ledger_stub(convos)
        census = {10: 9, 20: 1}
        self.run_pass(registry, census=census)
        result = self.run_pass(registry, census=census)
        refusals = [r for r in result['refused']
                    if 'reversal-guard' in r['reason']]
        self.assertEqual(len(refusals), 1, result['refused'])
        self.assertIn(B, refusals[0]['reason'])

    def test_t5_unrelated_keys_with_no_token_overlap_allowed(self):
        registry = self.base_registry(extra={
            '30': {'name': 'Zeta Area'},
            '40': {'name': 'Omega Area'},
        })
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.write_brain(f'{CHAT}_30', '# Zeta Area\n\n- zeta note\n')
        self.write_brain(f'{CHAT}_40', '# Omega Area\n\n- omega note\n')
        self.write_audit_row(split_row_fixture(
            ts=days_ago(10), tokens=['gamma', 'delta'],
            names={'from': 'Alpha Area', 'to': 'Beta Area'}))
        convos = {
            f'{CHAT}_30': [('c1', 'shared common topic zeta extra')],
            f'{CHAT}_40': [('c2', 'shared common topic second extra')],
        }
        self.set_ledger_stub(convos)
        census = {30: 9, 40: 1}
        self.run_pass(registry, census=census)
        result = self.run_pass(registry, census=census)
        self.assertEqual(
            [r for r in result['refused'] if 'reversal-guard' in r['reason']],
            [])
        # census 9 vs 1 makes Omega (_40) the source; it merges into Zeta.
        self.assertNotIn('40', self.load_registry()[CHAT])
        self.assertIn('## Absorbed from Omega Area (',
                      self.read_brain(f'{CHAT}_30'))


class CadenceWitnessTests(TaxonomyTestBase):
    def _retire_fixture(self, threads=('11', '12', '13', '14', '15'),
                        preseed_runs=1):
        names = {'11': 'Topic Eleven', '12': 'Topic Twelve',
                 '13': 'Topic Thirteen', '14': 'Topic Fourteen',
                 '15': 'Topic Fifteen'}
        registry = {'0': {'name': 'General'}}
        for tid in threads:
            registry[tid] = {'name': names.get(tid, f'Topic {tid}')}
        self.write_registry(registry)
        for tid in threads:
            brain = os.path.join(self.paths['topic_brains_dir'],
                                 f'{CHAT}_{tid}', 'BRAIN.md')
            os.makedirs(os.path.dirname(brain), exist_ok=True)
            with open(brain, 'w', encoding='utf-8') as f:
                f.write(f'# {names.get(tid, f"Topic {tid}")}\n\n- note\n')
            aged = (NOW - timedelta(days=100)).timestamp()
            os.utime(brain, (aged, aged))
        if preseed_runs is not None:
            self.write_state({
                f'retire:{CHAT}_{tid}': {'kind': 'retire',
                                         'runs': preseed_runs,
                                         'last_seen': iso(days_ago(1))}
                for tid in threads})
        self.set_ledger_stub({})  # no ledger: zero traffic everywhere

    def test_t6_cap_applies_three_defers_two_then_drains_queue(self):
        self._retire_fixture()
        result = self.run_pass(self.load_registry())
        self.assertEqual(len(result['decisions']), 3)
        self.assertEqual(len(result['deferred']), 2, result['deferred'])
        threads = self.load_registry()[CHAT]
        for tid in ('11', '12', '13'):
            self.assertNotIn(tid, threads)
        for tid in ('14', '15'):
            self.assertIn(tid, threads)
        # The next run applies exactly the deferred 2 first — and no third
        # (the retired three are gone from the registry).
        result2 = self.run_pass(self.load_registry())
        self.assertEqual(len(result2['decisions']), 2)
        self.assertEqual(len(result2['deferred']), 0)
        retired = [r for r in self.read_audit_rows()
                   if r['action'] == 'area-retired']
        self.assertEqual(len(retired), 5)

    def test_t7_cooldown_refuses_second_decision_at_10_days(self):
        registry = {'0': {'name': 'General'},
                    '50': {'name': 'Mango Area'},
                    '60': {'name': 'Papa Area'}}
        self.write_registry(registry)
        X, Y = f'{CHAT}_50', f'{CHAT}_60'
        self.write_brain(X, '# Mango Area\n\n- note\n')
        self.write_audit_row({
            'ts': iso(days_ago(10)), 'kind': 'taxonomy',
            'action': 'areas-merged', 'decision': 'merge', 'from': X, 'to': Y,
            'lineage': None, 'tokens': ['mango', 'pear'], 'evidence': {},
            'refId': 's-merge0000000', 'immuneUntil': None,
            'undoableUntil': iso(days_ago(-7)), 'reason': 'fixture merge',
            'names': {'from': 'Mango Area', 'description': '', 'to': 'Papa Area'}})
        self._retire_fixture(threads=('50',), preseed_runs=1)
        self.write_registry({'0': {'name': 'General'},
                             '50': {'name': 'Mango Area'},
                             '60': {'name': 'Papa Area'}})
        result = self.run_pass(self.load_registry())
        refusals = [r for r in result['refused'] if 'cooldown' in r['reason']]
        self.assertEqual(len(refusals), 1, result['refused'])
        self.assertIn(X, refusals[0]['reason'])
        self.assertIn('50', self.load_registry()[CHAT])

    def test_fold_rows_never_gate_structural_decisions(self):
        # Folds are non-structural and fire EVERY run on a matched area: a
        # fold row in the guard readers would cooldown the area forever and
        # hold the reversal token arm open for 90 days. Guards see structural
        # decisions only.
        registry = self.base_registry()
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.write_audit_row({
            'ts': iso(days_ago(1)), 'kind': 'taxonomy',
            'action': 'topic-folded', 'decision': 'fold',
            'from': f'{CHAT}_0', 'to': A, 'lineage': None,
            'tokens': ['alpha', 'area'], 'evidence': {'tokens': 5},
            'refId': 's-fold0000000', 'immuneUntil': None,
            'undoableUntil': None, 'reason': 'fixture fold'})
        self.set_ledger_stub(MERGE_CONVOS)
        self.run_pass(registry, census={10: 9, 20: 1})
        result2 = self.run_pass(self.load_registry(), census={10: 9, 20: 1})
        self.assertIn('areas-merged',
                      [d['action'] for d in result2['decisions']])
        self.assertFalse(any('cooldown' in r['reason'] or 'reversal' in r['reason']
                             for r in result2['refused']), result2['refused'])

    def test_t7_cooldown_passes_at_15_days(self):
        registry = {'0': {'name': 'General'},
                    '50': {'name': 'Mango Area'},
                    '60': {'name': 'Papa Area'}}
        X, Y = f'{CHAT}_50', f'{CHAT}_60'
        self.write_brain(X, '# Mango Area\n\n- note\n')
        self.write_audit_row({
            'ts': iso(days_ago(15)), 'kind': 'taxonomy',
            'action': 'areas-merged', 'decision': 'merge', 'from': X, 'to': Y,
            'lineage': None, 'tokens': ['mango', 'pear'], 'evidence': {},
            'refId': 's-merge0000001', 'immuneUntil': None,
            'undoableUntil': iso(days_ago(-7)), 'reason': 'fixture merge',
            'names': {'from': 'Mango Area', 'description': '', 'to': 'Papa Area'}})
        self._retire_fixture(threads=('50',), preseed_runs=1)
        self.write_registry(registry)
        result = self.run_pass(registry)
        self.assertEqual(
            [r for r in result['refused'] if 'cooldown' in r['reason']], [])
        self.assertNotIn('50', self.load_registry()[CHAT])
        self.assertIn('area-retired',
                      [r['action'] for r in self.read_audit_rows()])

    def test_migration_rows_are_invisible_to_the_reversal_guard(self):
        """Guard 5: a young kind:'migration' row with the SAME pair must not
        refuse a structural decision — only taxonomy rows lock."""
        registry = self.base_registry()
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.write_audit_row({
            'ts': iso(days_ago(5)), 'kind': 'migration',
            'action': 'migration-merged', 'decision': 'migration',
            'from': A, 'to': B, 'lineage': None, 'tokens': [],
            'evidence': {'night': 1}, 'refId': 's-migr0000000',
            'immuneUntil': None, 'undoableUntil': iso(days_ago(-7)),
            'reason': 'fixture fold', 'names': {'from': 'Alpha Area',
                                                'description': ''}})
        self.write_config('topics:\n'
                          '  consolidation:\n'
                          '    cooldown_days: 1\n')
        self.set_ledger_stub(MERGE_CONVOS)
        census = {10: 1, 20: 9}  # source=A this time — still the same pair
        self.run_pass(registry, census=census)
        result = self.run_pass(registry, census=census)
        self.assertEqual(
            [r for r in result['refused'] if 'reversal-guard' in r['reason']],
            [])
        self.assertNotIn('10', self.load_registry()[CHAT])


class FoldAndHideTests(TaxonomyTestBase):
    def test_fold_writes_pointer_unhides_and_audits(self):
        # Post-rehome live shape (consolidation-fencing wave, 2026-11-17):
        # standing areas live in chat '0' as pwa rows — every row OUTSIDE
        # chat '0' is §1-dead now and the fold pass fences it. The un-hide
        # FEATURE pins here on the live shape.
        registry = {'0': {'0': {'name': 'General'},
                          '30': {'name': 'Pets', 'seed_id': 'pets',
                                 'channel': 'pwa', 'hidden': True}}}
        self.write_registry(registry)
        recent = NOW - timedelta(hours=2)
        self.write_archive([
            {'thread_id': 0, 'role': 'user', 'message_id': 501,
             'timestamp': iso(recent), 'text': 'pets dog cat vet supplies'},
        ])
        result = self.run_pass(registry)
        folds = [d for d in result['decisions'] if d['action'] == 'topic-folded']
        self.assertEqual(len(folds), 1)
        self.assertEqual(folds[0]['to'], '0_30')
        brain = self.read_brain('0_30')
        self.assertIn('## Filed from General (', brain)
        self.assertIn('- 501:', brain)
        actions = [row['action'] for row in self.read_audit_rows()]
        self.assertIn('topic-folded', actions)
        self.assertIn('area-unhidden', actions)
        self.assertNotIn('hidden',
                         self.load_registry()['0']['30'])

    def test_fold_does_not_unhide_a_forced_hidden_area(self):
        self.write_config('topics:\n'
                          '  hidden_areas:\n'
                          '    - pets\n')
        registry = {'0': {'name': 'General'},
                    '30': {'name': 'Pets', 'seed_id': 'pets', 'hidden': True}}
        self.write_registry(registry)
        self.write_archive([
            {'thread_id': 0, 'role': 'user', 'message_id': 502,
             'timestamp': iso(NOW - timedelta(hours=1)),
             'text': 'pets dog cat vet supplies'},
        ])
        self.run_pass(registry)
        self.assertIs(True, self.load_registry()[CHAT]['30'].get('hidden'))

    def test_dry_run_writes_nothing(self):
        registry = {'0': {'name': 'General'},
                    '30': {'name': 'Pets', 'seed_id': 'pets', 'hidden': True}}
        self.write_registry(registry)
        self.write_archive([
            {'thread_id': 0, 'role': 'user', 'message_id': 503,
             'timestamp': iso(NOW - timedelta(hours=1)),
             'text': 'pets dog cat vet supplies'},
        ])
        result = self.run_pass(registry, dry=True)
        self.assertTrue(all(d.get('dry_run') for d in result['decisions']))
        self.assertIsNone(tc.read_brain(self.paths, f'{CHAT}_30'))
        self.assertFalse(os.path.exists(self.paths['consolidation_audit']))
        self.assertIs(True, self.load_registry()[CHAT]['30'].get('hidden'))

    def _seeded_pets(self, seed_age_days):
        registry = {'0': {'name': 'General'},
                    '30': {'name': 'Pets', 'seed_id': 'pets'}}
        self.write_registry(registry)
        self.write_audit_row({
            'ts': iso(days_ago(seed_age_days)), 'kind': 'migration',
            'action': 'seed-installed', 'decision': 'seed', 'from': None,
            'to': f'{CHAT}_30', 'lineage': None, 'tokens': [],
            'evidence': {'rank': 4}, 'refId': 's-seed0000000',
            'immuneUntil': None, 'undoableUntil': None,
            'reason': 'seed pets installed'})

    def test_t8_seed_area_stays_visible_before_hide_days(self):
        self._seeded_pets(90 - 1)
        self.set_ledger_stub({})
        result = self.run_pass(self.load_registry())
        self.assertNotIn('area-hidden',
                         [d['action'] for d in result['decisions']])
        self.assertNotIn('hidden', self.load_registry()[CHAT]['30'])

    def test_t8_seed_area_hides_after_hide_days(self):
        self._seeded_pets(90 + 1)
        self.set_ledger_stub({})
        result = self.run_pass(self.load_registry())
        self.assertIn('area-hidden',
                      [d['action'] for d in result['decisions']])
        self.assertIs(True, self.load_registry()[CHAT]['30'].get('hidden'))
        self.assertIn('area-hidden',
                      [r['action'] for r in self.read_audit_rows()])
        # A seed area HIDES — it is never retired.
        self.assertIn('30', self.load_registry()[CHAT])

    def test_t8_bang_override_keeps_seed_visible(self):
        self.write_config('topics:\n'
                          '  hidden_areas:\n'
                          '    - "!pets"\n')
        self._seeded_pets(90 + 1)
        self.set_ledger_stub({})
        self.run_pass(self.load_registry())
        self.assertNotIn('hidden', self.load_registry()[CHAT]['30'])
        # And a pre-hidden forced-visible area is un-hidden.
        registry = self.load_registry()
        registry[CHAT]['30']['hidden'] = True
        self.write_registry(registry)
        self.run_pass(registry)
        self.assertNotIn('hidden', self.load_registry()[CHAT]['30'])

    def test_t8_fold_match_unhides(self):
        # Post-rehome live shape (see test_fold_writes_pointer_unhides_and_audits).
        registry = {'0': {'0': {'name': 'General'},
                          '30': {'name': 'Pets', 'seed_id': 'pets',
                                 'channel': 'pwa', 'hidden': True}}}
        self.write_registry(registry)
        self.write_archive([
            {'thread_id': 0, 'role': 'user', 'message_id': 510,
             'timestamp': iso(NOW - timedelta(hours=1)),
             'text': 'pets dog cat vet supplies'},
        ])
        self.run_pass(registry)
        self.assertNotIn('hidden', self.load_registry()['0']['30'])

    def test_seed_areas_never_a_merge_source(self):
        registry = {'0': {'name': 'General'},
                    '30': {'name': 'Pets', 'seed_id': 'pets'},
                    '40': {'name': 'Vet Stuff'}}
        self.write_registry(registry)
        convos = {
            f'{CHAT}_30': [('c1', 'shared common topic pets extra')],
            f'{CHAT}_40': [('c2', 'shared common topic third extra')],
        }
        self.set_ledger_stub(convos)
        self.write_state({
            'merge:' + '<>'.join(sorted([f'{CHAT}_30', f'{CHAT}_40'])):
                {'kind': 'merge', 'runs': 2, 'last_seen': iso(days_ago(1))}})
        census = {30: 1, 40: 9}  # source = the seed area (30)
        result = self.run_pass(registry, census=census)
        refusals = [r for r in result['refused']
                    if 'seed-areas-never-a-source' in r['reason']]
        self.assertEqual(len(refusals), 1, result['refused'])
        self.assertIn('30', self.load_registry()[CHAT])


class AddSplitMergeTests(TaxonomyTestBase):
    def _bucket_cluster_fixture(self, n=6):
        registry = {'0': {'name': 'General'},
                    '10': {'name': 'Alpha Area'}}
        self.write_registry(registry)
        self.write_archive([
            {'thread_id': 0, 'role': 'user', 'message_id': 700 + i,
             'timestamp': iso(NOW - timedelta(hours=3 + i)),
             'text': f'crypto portfolio review {i}'}
            for i in range(n)])

    def test_add_mints_on_second_consecutive_run(self):
        self._bucket_cluster_fixture()
        self.stub_api()
        registry = self.load_registry()
        result1 = self.run_pass(registry)
        self.assertNotIn('area-added', [d['action'] for d in result1['decisions']])
        with open(os.path.join(self.pa_home, tc.TAXONOMY_STATE_FILE),
                  encoding='utf-8') as f:
            state = json.load(f)
        self.assertEqual(list(state['observed'].values())[0]['runs'], 1)
        result2 = self.run_pass(registry)
        added = [d for d in result2['decisions'] if d['action'] == 'area-added']
        self.assertEqual(len(added), 1)
        threads = self.load_registry()['0']
        self.assertEqual(len(self.created), 1)
        entry = threads['1']
        self.assertEqual(entry['kind'], 'standing')
        self.assertEqual(entry['tokens'],
                         ['0', '1', '2', '3', '4', '5', 'crypto',
                          'portfolio', 'review'])
        self.assertLessEqual(len(entry['description']), 160)
        self.assertEqual(entry['channel'], 'pwa')
        row = [r for r in self.read_audit_rows() if r['action'] == 'area-added'][0]
        self.assertEqual(row['to'], '0_1')
        self.assertIsNotNone(row['immuneUntil'])
        self.assertEqual(row['evidence']['conversations'], 6)

    def test_add_mint_failure_refuses_and_writes_no_row(self):
        self._bucket_cluster_fixture()
        self.stub_api()

        def boom(name, description, pa_home):
            raise RuntimeError('pa CLI not found')
        tc.mint_pwa_lane = boom
        registry = self.load_registry()
        self.run_pass(registry)
        result2 = self.run_pass(registry)
        self.assertNotIn('area-added', [d['action'] for d in result2['decisions']])
        self.assertTrue(any('add: mint failed (pa CLI not found)' in r.get('reason', '')
                            for r in result2['refused']), result2['refused'])
        self.assertNotIn('0', self.load_registry())

    def test_add_covered_cluster_is_skipped(self):
        self._bucket_cluster_fixture()
        registry = self.load_registry()
        registry[CHAT]['10'] = {'name': 'Crypto Area',
                                'tokens': ['crypto', 'portfolio', 'review']}
        self.write_registry(registry)
        self.stub_api()
        self.run_pass(registry)
        result2 = self.run_pass(self.load_registry())
        self.assertNotIn('area-added', [d['action'] for d in result2['decisions']])

    def test_add_same_run_name_collision_mints_once(self):
        # Two bucket clusters whose fallback name is identical ("Alpha Beta
        # Common1"): the second mint must refuse BEFORE createForumTopic —
        # an apply-time-only in-lock check would orphan a second Telegram
        # topic in the chat (and re-mint one every following run).
        registry = {'0': {'name': 'General'}}
        self.write_registry(registry)

        def items(tag, base):
            text = (f'alpha beta gamma delta common1 common2 '
                    f'zz{tag}a zz{tag}b zz{tag}c zz{tag}d zz{tag}e '
                    f'zz{tag}f zz{tag}g zz{tag}h')
            return [{'thread_id': 0, 'role': 'user', 'message_id': base + i,
                     'timestamp': iso(NOW - timedelta(hours=3 + i)),
                     'text': text}
                    for i in range(6)]

        self.write_archive(items('a', 900) + items('b', 950))
        self.stub_api()
        self.run_pass(registry)
        self.assertEqual(self.created, [])  # cadence: nothing mints on run 1
        result2 = self.run_pass(self.load_registry())
        added = [d for d in result2['decisions']
                 if d['action'] == 'area-added']
        self.assertEqual(len(added), 1)
        self.assertEqual(len(self.created), 1)  # second mint never reached the spine
        self.assertTrue(any('name collision' in r.get('reason', '')
                            for r in result2['refused']))

    def test_split_mints_child_with_lineage_and_immunity(self):
        registry = {'0': {'name': 'General'},
                    '10': {'name': 'Alpha Area'}}
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n' + '- note\n' * 4200)  # > 8192
        convos = [('k1', 'vet pets dog health 100')] * 6 + \
                 [('m1', 'travel flight booking trip 200')] * 6
        self.set_ledger_stub({A: convos})
        self.stub_api()
        self.run_pass(registry)
        result2 = self.run_pass(self.load_registry())
        splits = [d for d in result2['decisions'] if d['action'] == 'area-split']
        self.assertEqual(len(splits), 1)
        threads = self.load_registry()['0']
        child = threads['1']
        self.assertEqual(child['channel'], 'pwa')
        self.assertEqual(child['kind'], 'standing')
        self.assertEqual(child['lineage']['parent'], A)
        self.assertIsNotNone(child['lineage']['splitAt'])
        row = [r for r in self.read_audit_rows() if r['action'] == 'area-split'][0]
        self.assertEqual(row['from'], A)
        self.assertEqual(row['to'], '0_1')
        self.assertEqual(row['lineage']['parent'], A)
        self.assertIsNotNone(row['immuneUntil'])  # both parent and child immune
        self.assertNotEqual(row['tokens'], [])

    def test_merge_areas_runs_merge_topic_internals(self):
        registry = self.base_registry()
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.set_ledger_stub(MERGE_CONVOS)
        self.run_pass(registry, census={10: 9, 20: 1})
        result2 = self.run_pass(self.load_registry(), census={10: 9, 20: 1})
        self.assertIn('areas-merged', [d['action'] for d in result2['decisions']])
        self.assertNotIn('20', self.load_registry()[CHAT])
        self.assertIn('## Absorbed from Beta Area (', self.read_brain(A))
        row = [r for r in self.read_audit_rows()
               if r['action'] == 'areas-merged'][0]
        self.assertIsNotNone(row['undoableUntil'])

    def test_merge_areas_busy_smaller_area_never_merges(self):
        # §4.7 merge evidence: the SMALLER area must be < 3 turns/24 h.
        # Both areas busy (min census 5 >= MIN_TURNS) — inseparable token
        # sets alone must NOT merge (the anti-merge direction).
        registry = self.base_registry()
        self.write_registry(registry)
        self.write_brain(A, '# Alpha Area\n\n- alpha note\n')
        self.write_brain(B, '# Beta Area\n\n- beta note\n')
        self.set_ledger_stub(MERGE_CONVOS)
        self.run_pass(registry, census={10: 9, 20: 5})
        result2 = self.run_pass(self.load_registry(), census={10: 9, 20: 5})
        self.assertNotIn('areas-merged',
                         [d['action'] for d in result2['decisions']])
        self.assertIn('20', self.load_registry()[CHAT])

    def test_rename_fails_validator_gets_mechanical_fix(self):
        registry = {'0': {'name': 'General'},
                    '70': {'name': 'lower Start'}}
        self.write_registry(registry)
        # A brain keeps the two-pass cadence from retiring the area mid-test
        # (no ledger + no brain is exactly the retire evidence; this test is
        # about the rename pass, not retirement).
        self.write_brain(f'{CHAT}_70', '# lower Start\n\n- note\n')
        self.stub_api()
        self.run_pass(registry)
        result = self.run_pass(registry)
        # Deliberate current behavior (WP-12 refusal, kept by the telegram
        # wean; operator flag O6 is the pending decision that would flip this
        # back to a mechanical registry rename): the name is unchanged and the
        # refusal is reported.
        self.assertEqual(self.load_registry()[CHAT]['70']['name'],
                         'lower Start')
        self.assertTrue(any('WP-12 retired the forum-topic rename arm' in r['reason']
                            for r in result['refused']), result['refused'])
        self.assertNotIn('area-renamed',
                         [r['action'] for r in self.read_audit_rows()])

    def test_seed_canonical_case_upgrade(self):
        registry = {'0': {'name': 'General'},
                    '80': {'name': 'health', 'seed_id': 'health'}}
        self.write_registry(registry)
        self.stub_api()
        result = self.run_pass(registry)
        # Deliberate current behavior (see the rename test above; O6): the
        # canonical-case upgrade is a rename, so the name stays and the
        # refusal is reported.
        self.assertEqual(self.load_registry()[CHAT]['80']['name'], 'health')
        self.assertTrue(any('WP-12 retired the forum-topic rename arm' in r['reason']
                            for r in result['refused']), result['refused'])

    def test_rename_chat0_registry_only(self):
        # O6 re-enable (lane librarian wave, 2026-11-18, SPEC §2.3): a
        # chat-'0' row's mechanical rename is a REGISTRY-only edit — the name
        # is fixed, the audit row is undoable for 7 days and carries
        # names.from/to; renames stay outside the decision cap.
        registry = {'0': {'0': {'name': 'Inbox'},
                          '5': {'name': 'lower Start', 'channel': 'pwa'}}}
        self.write_registry(registry)
        self.write_brain('0_5', '# lower Start\n\n- note\n')
        self.stub_api()
        first = self.run_pass(registry)
        self.run_pass(registry)  # rename is immediate (pass 1); pass 2 is a no-op
        self.assertEqual(self.load_registry()['0']['5']['name'], 'Lower Start')
        rows = [r for r in self.read_audit_rows()
                if r['action'] == 'area-renamed']
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['names'],
                         {'from': 'lower Start', 'to': 'Lower Start'})
        self.assertEqual(rows[0]['undoableUntil'],
                         iso(NOW + timedelta(days=7)))
        renamed = [d for d in first['decisions']
                   if d['action'] == 'area-renamed']
        self.assertEqual(len(renamed), 1)

    def test_rename_telegram_row_still_refused(self):
        # The telegram-keyed refusal keeps the BYTE-IDENTICAL WP-12 string —
        # only chat-'0' rows are registry-renamable (SPEC §2.3).
        registry = {'0': {'name': 'General'},
                    '70': {'name': 'lower Start'}}
        self.write_registry(registry)
        self.write_brain(f'{CHAT}_70', '# lower Start\n\n- note\n')
        self.stub_api()
        self.run_pass(registry)
        result = self.run_pass(registry)
        self.assertEqual(self.load_registry()[CHAT]['70']['name'],
                         'lower Start')
        refusals = [r['reason'] for r in result['refused']
                    if 'rename refused' in r['reason']]
        self.assertEqual(
            refusals,
            ['rename refused: WP-12 retired the forum-topic rename arm '
             '(the bot tree is gone); telegram-keyed registry rows are '
             'frozen'])
        self.assertNotIn('area-renamed',
                         [r['action'] for r in self.read_audit_rows()])

    def test_seed_canonical_case_upgrade_chat0(self):
        # O6 re-enable: the seed canonical-case upgrade is a registry rename
        # for chat-'0' rows too (same audit shape as the mechanical fix).
        registry = {'0': {'0': {'name': 'General'},
                          '3': {'name': 'health', 'seed_id': 'health',
                                'channel': 'pwa'}}}
        self.write_registry(registry)
        self.write_brain('0_3', '# health\n\n- note\n')
        self.stub_api()
        self.run_pass(registry)
        self.run_pass(registry)
        canonical = tc.SEED_BY_ID['health']['name']
        self.assertEqual(canonical, 'Health')
        self.assertEqual(self.load_registry()['0']['3']['name'], canonical)
        rows = [r for r in self.read_audit_rows()
                if r['action'] == 'area-renamed']
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['names'],
                         {'from': 'health', 'to': canonical})
        self.assertEqual(rows[0]['undoableUntil'],
                         iso(NOW + timedelta(days=7)))

    def test_taxonomy_undo_unmerge_reregisters(self):
        registry = {'0': {'name': 'General'},
                    '20': {'name': 'Beta Area'}}
        self.write_registry(registry)
        self.write_audit_row({
            'ts': iso(days_ago(1)), 'kind': 'taxonomy',
            'action': 'areas-merged', 'decision': 'merge', 'from': A, 'to': B,
            'lineage': None, 'tokens': ['alpha'], 'evidence': {},
            'refId': 's-undo0000000', 'immuneUntil': None,
            'undoableUntil': iso(days_ago(-7)), 'reason': 'fixture',
            'names': {'from': 'Alpha Area', 'description': 'alpha desc',
                      'to': 'Beta Area'}})
        rc = tc.taxonomy_undo(self.paths, 's-undo0000000')
        self.assertEqual(rc, 0)
        entry = self.load_registry()[CHAT]['10']
        self.assertEqual(entry['name'], 'Alpha Area')
        self.assertEqual(entry['description'], 'alpha desc')
        self.assertNotIn('seed_id', entry)  # restored standing, no seed stamps
        self.assertIn('undo-of', [r['action'] for r in self.read_audit_rows()])

    def test_taxonomy_undo_unadd_retires(self):
        registry = {'0': {'name': 'General'},
                    '55': {'name': 'Crypto Portfolio Review',
                           'kind': 'standing',
                           'tokens': ['crypto', 'portfolio']}}
        self.write_registry(registry)
        self.write_audit_row({
            'ts': iso(days_ago(1)), 'kind': 'taxonomy',
            'action': 'area-added', 'decision': 'add', 'from': None,
            'to': f'{CHAT}_55', 'lineage': None, 'tokens': ['crypto'],
            'evidence': {}, 'refId': 's-undo0000001', 'immuneUntil': None,
            'undoableUntil': None, 'reason': 'fixture add',
            'names': {'from': None, 'to': 'Crypto Portfolio Review'}})
        rc = tc.taxonomy_undo(self.paths, 's-undo0000001')
        self.assertEqual(rc, 0)
        self.assertNotIn('55', self.load_registry()[CHAT])

    def test_taxonomy_undo_unknown_ref_fails(self):
        self.assertEqual(tc.taxonomy_undo(self.paths, 's-nope00000000'), 1)


class MigrateTests(TaxonomyTestBase):
    def _manifest(self, extra_folds=None):
        folds = [
            {'from_key': f'{CHAT}_1', 'into': 'health', 'night': 1},
            {'from_key': f'{CHAT}_2', 'into': 'health', 'night': 1},
            {'from_key': f'{CHAT}_3', 'into': 'bucket', 'night': 1},
            {'from_key': f'{CHAT}_4', 'into': 'pets', 'night': 2},
        ]
        if extra_folds:
            folds.extend(extra_folds)
        return {
            'version': 1, 'chat_id': CHAT,
            'seed': [
                {'seed_id': 'health', 'name': 'Health',
                 'reuse_existing_key': f'{CHAT}_172'},
                {'seed_id': 'pets', 'name': 'Pets', 'reuse_existing_key': None},
                {'seed_id': 'fitness-sport', 'name': 'Fitness & Sport',
                 'reuse_existing_key': f'{CHAT}_8306'},
            ],
            'stamps': [{'key': f'{CHAT}_29', 'kind': 'ops'}],
            'bucket_key': f'{CHAT}_0',
            'bucket_rename': {'key': f'{CHAT}_0', 'to': 'Miscellaneous'},
            'folds': folds,
        }

    def _base_registry(self):
        return {
            '0': {'name': 'general-knowledge'},
            '1': {'name': 'Learning Notes', 'description': 'learning'},
            '2': {'name': 'Study Group', 'description': 'study'},
            '3': {'name': 'Random Catchall', 'description': 'misc'},
            '4': {'name': 'Animal Log', 'description': 'animals'},
            '172': {'name': 'health', 'description': 'health stuff'},
            '8306': {'name': 'Fitness Training', 'description': 'training'},
            '29': {'name': 'daily-briefings'},
        }

    def migrate(self, manifest, *argv):
        path = os.path.join(self.pa_home, 'migration-manifest.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(manifest, f)
        import io
        from unittest.mock import patch
        # --undo takes a topic key that starts with '-' — use the = form so
        # argparse does not parse it as an option.
        fixed, skip = [], False
        for i, a in enumerate(argv):
            if skip:
                skip = False
                continue
            if a == '--undo' and i + 1 < len(argv):
                fixed.append('--undo=' + argv[i + 1])
                skip = True
                continue
            fixed.append(a)
        argv = fixed
        buf, err = io.StringIO(), io.StringIO()
        with patch('sys.stdout', buf), patch('sys.stderr', err):
            rc = tc.main(['migrate', '--manifest', path, *argv])
        return rc, buf.getvalue(), err.getvalue()

    def test_seed_night_dry_run_writes_nothing_and_prints_fold_plan(self):
        self.write_registry(self._base_registry())
        rc, out, err = self.migrate(self._manifest(), '--dry-run')
        self.assertEqual(rc, 0)
        self.assertIn("SEED PROMOTE", out)
        self.assertIn("SEED MINT pets", out)
        self.assertIn('Fitness Training', out)
        self.assertIn('SEED STAMP', out)
        self.assertIn('SEED BUCKET-RENAME', out)
        self.assertIn('fold night 1', out)
        self.assertNotIn('TOPIC_MIGRATE_RESULT: night=0', out)
        registry = self.load_registry()[CHAT]
        self.assertNotIn('seed_id', registry['172'])
        self.assertEqual(registry['0']['name'], 'general-knowledge')

    def test_seed_night_applies_in_one_pass_and_is_idempotent(self):
        self.write_registry(self._base_registry())
        self.stub_api()
        rc, out, err = self.migrate(self._manifest(), '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('TOPIC_MIGRATE_RESULT: night=0', out)
        threads = self.load_registry()[CHAT]
        # reuse: health stamped in place (case-only name, no rename needed)
        self.assertEqual(threads['172']['seed_id'], 'health')
        self.assertEqual(threads['172']['kind'], 'standing')
        # promotion renamed BEYOND case to the seed name
        self.assertEqual(threads['8306']['name'], 'Fitness & Sport')
        self.assertEqual(threads['8306']['seed_id'], 'fitness-sport')
        # minted seed row carries the seed aliases as tokens
        # minted seed rows are pwa lanes under chat '0' (the mint spine)
        lanes = self.load_registry()['0']
        minted = [lanes[t] for t in lanes
                  if lanes[t].get('seed_id') == 'pets'][0]
        self.assertEqual(minted['channel'], 'pwa')
        self.assertEqual(minted['kind'], 'standing')
        self.assertIn('pets', minted['tokens'])
        # ops stamp + bucket rename
        self.assertEqual(threads['29']['kind'], 'ops')
        self.assertEqual(threads['0']['name'], 'Miscellaneous')
        seeded = [r for r in self.read_audit_rows()
                  if r.get('action') == 'seed-installed']
        self.assertGreaterEqual(len(seeded), 4)
        # idempotent re-run: already stamped — night 0 is a no-op
        rc2, out2, _ = self.migrate(self._manifest(), '--night', '0')
        self.assertEqual(rc2, 0)
        self.assertIn('seed night already applied', out2)

    def test_seed_night_rerun_after_lost_audit_reuses_lanes_without_duplicates(self):
        # A retry of night 0 re-plans the mints; the spine answers 'reused'
        # for lanes that already exist, which counts as success (idempotent).
        self.write_registry(self._base_registry())
        self.stub_api()
        rc, out, err = self.migrate(self._manifest(), '--yes')
        self.assertEqual(rc, 0, out + err)
        lanes_before = self.load_registry()['0']
        os.remove(self.paths['consolidation_audit'])  # simulate a partial first run
        rc2, out2, err2 = self.migrate(self._manifest(), '--yes')
        self.assertEqual(rc2, 0, out2 + err2)
        self.assertIn('failed=0', out2)
        self.assertNotIn('seed mint', err2)
        lanes_after = self.load_registry()['0']
        self.assertEqual(sorted(lanes_after), sorted(lanes_before))
        names = [r['name'] for r in lanes_after.values()]
        self.assertEqual(len(names), len(set(names)))
        self.assertEqual(lanes_after, lanes_before)

    def test_seed_night_before_fold_night_is_enforced(self):
        self.write_registry(self._base_registry())
        rc, out, err = self.migrate(self._manifest(), '--night', '1', '--yes')
        self.assertEqual(rc, 1)
        self.assertIn('seed night 0 has not been applied', err)

    def _seeded(self):
        self.write_registry(self._base_registry())
        self.stub_api()
        self.migrate(self._manifest(), '--yes')
        self.write_brain(f'{CHAT}_1', '# Learning Notes\n\n- note\n')
        self.write_brain(f'{CHAT}_2', '# Study Group\n\n- note\n')
        self.write_brain(f'{CHAT}_3', '# Random Catchall\n\n- note\n')
        self.write_brain(f'{CHAT}_4', '# Animal Log\n\n- note\n')
        return self.load_registry()

    def test_fold_night_applies_and_audits_migration_rows(self):
        self._seeded()
        rc, out, _ = self.migrate(self._manifest(), '--night', '1', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn('TOPIC_MIGRATE_RESULT: night=1 merged=3', out)
        threads = self.load_registry()[CHAT]
        for tid in ('1', '2', '3'):
            self.assertNotIn(tid, threads)
        rows = [r for r in self.read_audit_rows()
                if r.get('action') == 'migration-merged']
        self.assertEqual(len(rows), 3)
        self.assertEqual(sorted(r['from'] for r in rows),
                         sorted([f'{CHAT}_1', f'{CHAT}_2', f'{CHAT}_3']),
                         'one migration-merged audit row per merged source')
        for row in rows:
            self.assertEqual(row['kind'], 'migration')
            self.assertIsNotNone(row['undoableUntil'])
            self.assertIn('from', row['names'])
        # night 2 untouched by a --night 1 run
        self.assertIn('4', threads)

    def test_fold_night_dry_run_prints_plan_and_writes_nothing(self):
        self._seeded()
        reg_before = open(self.paths['topic_names'], 'rb').read()
        audit_before = open(self.paths['consolidation_audit'], 'rb').read()
        rc, out, _ = self.migrate(self._manifest(), '--dry-run')
        self.assertEqual(rc, 0)
        self.assertIn(f'MERGE {CHAT}_1', out)
        self.assertIn('DRY-RUN: night 1 plan ready (pass --yes to apply)',
                      out)
        self.assertNotIn('TOPIC_MIGRATE_RESULT', out)
        self.assertEqual(
            open(self.paths['topic_names'], 'rb').read(), reg_before,
            'fold-night --dry-run leaves the registry byte-identical')
        self.assertEqual(
            open(self.paths['consolidation_audit'], 'rb').read(),
            audit_before,
            'fold-night --dry-run leaves the audit byte-identical')
        # brains too: no absorbed sections, no folded-into stamps anywhere
        for tid in ('1', '2', '3'):
            content = self.read_brain(f'{CHAT}_{tid}')
            self.assertNotIn('folded-into', content)
            self.assertNotIn('Absorbed', content)

    def test_fold_night_omitted_applies_oldest_unapplied(self):
        self._seeded()
        rc, out, _ = self.migrate(self._manifest(), '--yes')
        self.assertIn('night=1', out)
        rc2, out2, _ = self.migrate(self._manifest(), '--yes')
        self.assertIn('night=2', out2)
        rc3, out3, _ = self.migrate(self._manifest(), '--yes')
        self.assertIn('all manifest nights applied', out3)

    def test_fold_night_skips_live_records_and_refolds(self):
        self._seeded()
        # thread 2 has a live orchestrator thread → skipped, night re-runs
        os.makedirs(self.paths['topic_threads_dir'], exist_ok=True)
        with open(os.path.join(self.paths['topic_threads_dir'],
                               f'{CHAT}_2.json'), 'w', encoding='utf-8') as f:
            json.dump({'t-1': {'id': 't-1', 'status': 'running'}}, f)
        rc, out, _ = self.migrate(self._manifest(), '--night', '1', '--yes')
        self.assertEqual(rc, 0)
        self.assertIn(f'SKIP {CHAT}_2: live records', out)
        self.assertIn('2', self.load_registry()[CHAT])
        # the orchestrator re-runs the night once the record went quiet
        os.remove(os.path.join(self.paths['topic_threads_dir'],
                               f'{CHAT}_2.json'))
        rc2, out2, _ = self.migrate(self._manifest(), '--night', '1', '--yes')
        self.assertIn('merged=1', out2)
        self.assertNotIn('2', self.load_registry()[CHAT])

    def test_fold_night_cap_is_five_per_invocation(self):
        extra = [{'from_key': f'{CHAT}_{tid}', 'into': 'health', 'night': 1}
                 for tid in range(5, 9)]  # 3 + 4 more = 7 rows in night 1
        self._seeded_with(extra_folds=extra)
        rc, out, _ = self.migrate(self._manifest(extra), '--night', '1', '--yes')
        self.assertIn('merged=5', out)
        self.assertIn('more than 5', out)
        rc2, out2, _ = self.migrate(self._manifest(extra), '--night', '1',
                                    '--yes')
        self.assertIn('merged=2', out2)

    def _seeded_with(self, extra_folds):
        """Seed night over a registry that also carries the extra fold
        sources, then brains for every fold source."""
        registry = self._base_registry()
        for tid in range(5, 9):
            registry[str(tid)] = {'name': f'Extra Topic {tid}'}
        self.write_registry(registry)
        self.stub_api()
        self.migrate(self._manifest(extra_folds), '--night', '0', '--yes')
        for tid in ('1', '2', '3', '4', '5', '6', '7', '8'):
            self.write_brain(f'{CHAT}_{tid}', f'# Topic {tid}\n\n- note\n')

    def test_migrate_undo_restores_then_refuses_after_window(self):
        self._seeded()
        self.migrate(self._manifest(), '--night', '1', '--yes')
        self.assertNotIn('1', self.load_registry()[CHAT])
        rc, out, _ = self.migrate(self._manifest(), '--undo', f'{CHAT}_1')
        self.assertEqual(rc, 0)
        entry = self.load_registry()[CHAT]['1']
        self.assertEqual(entry['name'], 'Learning Notes')
        self.assertEqual(entry['description'], 'learning')
        self.assertEqual(entry['channel'], 'telegram')
        self.assertNotIn('seed_id', entry)  # kind:'standing', no seed stamps
        self.assertIn('migration-undone',
                      [r['action'] for r in self.read_audit_rows()])
        # Expire the window, then undo must refuse.
        rows = self.read_audit_rows()
        for row in rows:
            if row.get('action') == 'migration-merged' and row.get('from') == f'{CHAT}_2':
                row['undoableUntil'] = iso(days_ago(1))
        with open(self.paths['consolidation_audit'], 'w', encoding='utf-8') as f:
            for row in rows:
                f.write(json.dumps(row) + '\n')
        rc2, _, err2 = self.migrate(self._manifest(), '--undo', f'{CHAT}_2')
        self.assertEqual(rc2, 1)
        self.assertIn('expired', err2)
        self.assertNotIn('2', self.load_registry()[CHAT])

    def test_t9_corrupt_registry_refuses_and_stays_untouched(self):
        self.write_registry(self._base_registry())
        path = self.paths['topic_names']
        with open(path, 'w', encoding='utf-8') as f:
            f.write('{"-100111": {"1": {"name": "x"}}')
        before = open(path, 'rb').read()
        with self.assertRaises(ValueError):
            tc.update_registry_locked(path, lambda fresh: None)
        self.assertEqual(open(path, 'rb').read(), before)
        manifest_path = os.path.join(self.pa_home, 'm.json')
        with open(manifest_path, 'w', encoding='utf-8') as f:
            json.dump(self._manifest(), f)
        import io
        from unittest.mock import patch
        buf, err = io.StringIO(), io.StringIO()
        with patch('sys.stdout', buf), patch('sys.stderr', err):
            rc = tc.main(['migrate', '--manifest', manifest_path, '--yes'])
        self.assertEqual(rc, 1)
        self.assertIn('ABORT', err.getvalue())
        self.assertEqual(open(path, 'rb').read(), before)


class NightlyResultTests(TaxonomyTestBase):
    def test_bare_run_emits_taxonomy_block(self):
        registry = {'0': {'name': 'General'},
                    '1': {'name': 'whatsapp-drafts'},
                    '2': {'name': 'whatsapp-integration'},
                    '5': {'name': 'Filler Five'},
                    '6': {'name': 'Filler Six'},
                    '7': {'name': 'Filler Seven'}}
        self.write_registry(registry)
        self.write_brain(f'{CHAT}_1', '# whatsapp-drafts\n\n- note\n')
        self.write_brain(f'{CHAT}_2', '# whatsapp-integration\n\n- note\n')
        turns = [{'thread_id': 1, 'timestamp': iso(NOW - timedelta(hours=2)),
                  'role': 'user', 'message_id': 1}]
        turns += [{'thread_id': 2, 'timestamp': iso(NOW - timedelta(hours=1)),
                   'message_id': 100 + i} for i in range(4)]
        # Guard filler: 5/6/7 carry 3 turns each so the pair under test sits
        # outside the top-3-by-activity guard (the existing suite's rule).
        turns += [{'thread_id': tid, 'timestamp': iso(NOW - timedelta(hours=1)),
                   'message_id': 200 + tid * 10 + i}
                  for tid in (5, 6, 7) for i in range(3)]
        self.write_archive(turns)
        prev_dt = tc.datetime

        class _Frozen(datetime):
            @classmethod
            def now(cls, tz=None):
                return (NOW if tz is None else NOW.astimezone(tz))
        tc.datetime = _Frozen
        try:
            import io
            from unittest.mock import patch
            buf = io.StringIO()
            with patch('sys.stdout', buf):
                rc = tc.run(pa_home=self.pa_home)
            self.assertEqual(rc, 0)
            lines = [l for l in buf.getvalue().splitlines()
                     if l.startswith('TOPIC_CONSOLIDATION_RESULT: ')]
            summary = json.loads(lines[0].split(': ', 1)[1])
        finally:
            tc.datetime = prev_dt
        self.assertIn('taxonomy', summary)
        self.assertEqual(sorted(summary['taxonomy'].keys()),
                         ['decisions', 'deferred', 'refused'])
        self.assertEqual(summary['merged'][0]['source'], f'{CHAT}_1')

    def test_taxonomy_subcommand_prints_result_line(self):
        registry = {'0': {'name': 'General'},
                    '10': {'name': 'Alpha Area'}}
        self.write_registry(registry)
        import io
        from unittest.mock import patch
        buf = io.StringIO()
        with patch('sys.stdout', buf):
            rc = tc.main(['taxonomy'])
        self.assertEqual(rc, 0)
        lines = [l for l in buf.getvalue().splitlines()
                 if l.startswith('TOPIC_TAXONOMY_RESULT: ')]
        self.assertEqual(len(lines), 1)
        payload = json.loads(lines[0].split(': ', 1)[1])
        self.assertEqual(sorted(payload.keys()),
                         ['decisions', 'deferred', 'refused'])



    def test_validate_topic_name_accepts_ampersand_seed_names(self):
        """Regression (2026-09-26 census): the rename pass derived '&'-less
        twins for canonical seed names because validate_topic_name rejected
        '&'. The seed constant is the authoritative namer — ampersand
        connectives must validate."""
        for name in ('Family & Relationships', 'Home & Property',
                     'Fitness & Sport'):
            self.assertTrue(tc.validate_topic_name(name), name)
        self.assertFalse(tc.validate_topic_name('bad name'))
        self.assertFalse(tc.validate_topic_name('Hello; world'))


class CapSortMixedNaiveAwareTests(TaxonomyTestBase):
    """2026-10-19 fragment (naive-vs-aware crash): the cap sort fell back to
    naive datetime.min while last_decided holds _row_ts() AWARE values — any
    night with >= 2 eligible candidates whose touched keys MIX decided and
    undecided entries raised TypeError in eligible.sort. Empty-candidate
    nights never compared two keys, which is why they passed."""

    def _retire_fixture(self, threads=('11', '12', '13', '14', '15'),
                        preseed_runs=1):
        names = {'11': 'Topic Eleven', '12': 'Topic Twelve',
                 '13': 'Topic Thirteen', '14': 'Topic Fourteen',
                 '15': 'Topic Fifteen'}
        registry = {'0': {'name': 'General'}}
        for tid in threads:
            registry[tid] = {'name': names.get(tid, f'Topic {tid}')}
        self.write_registry(registry)
        for tid in threads:
            brain = os.path.join(self.paths['topic_brains_dir'],
                                 f'{CHAT}_{tid}', 'BRAIN.md')
            os.makedirs(os.path.dirname(brain), exist_ok=True)
            with open(brain, 'w', encoding='utf-8') as f:
                f.write(f'# {names.get(tid, f"Topic {tid}")}\n\n- note\n')
            aged = (NOW - timedelta(days=100)).timestamp()
            os.utime(brain, (aged, aged))
        if preseed_runs is not None:
            self.write_state({
                f'retire:{CHAT}_{tid}': {'kind': 'retire',
                                         'runs': preseed_runs,
                                         'last_seen': iso(days_ago(1))}
                for tid in threads})
        self.set_ledger_stub({})  # no ledger: zero traffic everywhere

    def test_two_retire_candidates_mixed_decided_keys(self):
        self._retire_fixture(threads=('31', '41'))
        k1, k2 = f'{CHAT}_31', f'{CHAT}_41'
        # A prior structural decision touching k1 ONLY: k1 becomes aware in
        # last_decided while k2 stays on the naive datetime.min fallback.
        # (from_key/to_key CHAT_99 keeps the reversal pair != {k1}, the 100d
        # ts clears the 14d cooldown, and retire's empty tokens keep the
        # reversal token arm silent.)
        self.write_audit_row(split_row_fixture(
            from_key=k1, to_key=f'{CHAT}_99', ts=days_ago(100),
            ref_id='s-mixed00000001'))
        result = self.run_pass(self.load_registry())
        decided = [(d['decision'], d['from']) for d in result['decisions']]
        # least-recently-decided-first: never-decided k2 precedes k1
        self.assertEqual(decided, [('retire', k2), ('retire', k1)])

    def test_immunity_refusal_tolerates_naive_immune_until(self):
        row = split_row_fixture(from_key=A, to_key=B, ts=days_ago(1),
                                ref_id='s-naive00000001', immune_days=30)
        row['immuneUntil'] = iso(days_ago(-29)).replace('+00:00', '')
        refusal = tc.immunity_refusal([row], [A], NOW)
        self.assertIsNotNone(refusal)
        self.assertIn('immunity', refusal)


if __name__ == '__main__':
    unittest.main()
