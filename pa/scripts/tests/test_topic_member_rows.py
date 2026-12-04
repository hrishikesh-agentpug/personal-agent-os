#!/usr/bin/env python3
"""WP-10 witnesses (account-isolation W2, SPEC §3.9.7): the nightly
consolidation never sees and never writes a member-owned registry row.

Member rows are chat-'0' rows carrying `tenant` (WP-7 §3.9.2 shape:
kind:'ops' + hidden:true, named `<Template> (t-<tenantId>)`). Ownership is
the TENANT field, never `hidden` or `kind` (C16), so every witness here
asserts on the tenant-carrying rows.

Two assertion layers per pass witness:
- the §3.9.7 behavioral outcome for that pass (member never a source/target,
  stays hidden, no pointer, name unchanged, never a candidate/successor);
- the SNAPSHOT contract (§3.9.7-3): the registry snapshot the pass consumed
  (obtained the way production obtains it — `_fresh_registry`, or the real
  `cmd_taxonomy` load, captured live) must carry no member row. This is the
  red-first discriminator: before WP-10 the snapshot is the raw registry and
  the leak assertion fails; after it, the operator view is clean.

Fixture convention mirrors test_topic_consolidation.py: temp PA_HOME, frozen
module clock, fixture timestamps relative to NOW. unittest only (CI collects
with `unittest discover`; no pytest import).
"""

import argparse
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import topic_consolidation as tc  # noqa: E402

NOW = datetime(2026, 11, 26, 12, 0, 0, tzinfo=timezone.utc)

OP_AREA_KEY = '0_7'    # operator standing area 'Ops Hub'
OP_AREA_KEY2 = '0_8'   # operator standing area 'Care Circle'
MEMBER_KEY = '0_4'     # member row, tenant t-100, 'Ops Hub (t-100)'
MEMBER_KEY2 = '0_9'    # member row, tenant t-200, 'Care Circle (t-200)'
BUCKET_KEY = '0_0'


def now_utc() -> datetime:
    return NOW


def member_row(template: str, tenant: str) -> dict:
    """The WP-7 §3.9.2 row shape, exactly as ensureMemberAreas writes it."""
    return {
        'name': f'{template} ({tenant})',
        'description': f'{template} standing area',
        'channel': 'pwa',
        'kind': 'ops',
        'hidden': True,
        'tenant': tenant,
        'template_id': template.lower(),
    }


def member_leaks(registry: dict) -> list:
    """Member-owned rows visible in a registry snapshot — §3.9.7-1's own
    definition (a dict entry carrying 'tenant'). Empty for an operator view."""
    return [(chat, thread)
            for chat, threads in registry.items()
            if isinstance(threads, dict)
            for thread, entry in threads.items()
            if isinstance(entry, dict) and 'tenant' in entry]


def decision_triples(result: dict) -> list:
    return [(d.get('action'), d.get('from'), d.get('to'))
            for d in result.get('decisions', [])]


class _FrozenDateTime(datetime):
    @classmethod
    def now(cls, tz=None):  # noqa: N805 — classmethod on a datetime subclass
        return NOW.astimezone(tz) if tz is not None else NOW


class MemberRowsTestBase(unittest.TestCase):
    """PA_HOME-scoped fixture: operator area(s) + WP-7-shape member rows."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix='tc-member-')
        self.pa_home = os.path.join(self.test_dir, 'pa')
        os.makedirs(self.pa_home, exist_ok=True)
        self.paths = tc.resolve_paths(self.pa_home)
        self.prev_pa_home = os.environ.get('PA_HOME')
        os.environ['PA_HOME'] = self.pa_home
        self.prev_datetime = tc.datetime
        tc.datetime = _FrozenDateTime
        self.cfg = tc.read_topics_config(self.pa_home)  # no config.yaml: defaults

    def tearDown(self):
        tc.datetime = self.prev_datetime
        if self.prev_pa_home is not None:
            os.environ['PA_HOME'] = self.prev_pa_home
        else:
            os.environ.pop('PA_HOME', None)
        shutil.rmtree(self.test_dir, ignore_errors=True)

    # ── fixture builders ─────────────────────────────────────────────────────

    def base_registry(self, op_area_extra: dict = None,
                      member_rows: bool = True) -> dict:
        chat0 = {
            '0': {'name': 'Miscellaneous', 'kind': 'bucket'},
            '7': {'name': 'Ops Hub', 'channel': 'pwa'},   # 0_7, the op area
        }
        if isinstance(op_area_extra, dict):
            chat0['7'].update(op_area_extra)
        if member_rows:
            chat0['4'] = member_row('Ops Hub', 't-100')       # 0_4
            chat0['9'] = member_row('Care Circle', 't-200')   # 0_9
        return {'0': chat0}

    def write_registry(self, registry: dict) -> None:
        """Persist via the module's own writer (same indent/newline format a
        run writes, so byte comparisons are format-stable)."""
        os.makedirs(os.path.dirname(self.paths['topic_names']), exist_ok=True)
        tc.save_registry(self.paths['topic_names'], registry)

    def registry_file_member_rows(self, home: str = None) -> dict:
        paths = tc.resolve_paths(home) if home else self.paths
        with open(paths['topic_names'], 'r', encoding='utf-8') as f:
            data = json.load(f)
        return {f'{chat}_{thread}': json.dumps(entry, sort_keys=True)
                for chat, threads in data.items() if isinstance(threads, dict)
                for thread, entry in threads.items()
                if isinstance(entry, dict) and 'tenant' in entry}

    def write_bucket_turns(self, texts: list) -> None:
        """conversation-history.jsonl turns on the bucket thread (0), role user."""
        lines = []
        for i, text in enumerate(texts):
            lines.append(json.dumps({
                'role': 'user', 'thread_id': 0, 'message_id': 100 + i,
                'timestamp': (NOW - timedelta(hours=1)).isoformat(),
                'text': text}))
        with open(self.paths['conversation_history'], 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines) + '\n')

    def write_brain(self, topic_key: str, content: str) -> None:
        brain_dir = os.path.join(self.paths['topic_brains_dir'], topic_key)
        os.makedirs(brain_dir, exist_ok=True)
        with open(os.path.join(brain_dir, 'BRAIN.md'), 'w', encoding='utf-8') as f:
            f.write(content)

    def append_audit_row(self, row: dict) -> None:
        with open(self.paths['consolidation_audit'], 'a', encoding='utf-8') as f:
            f.write(json.dumps(row) + '\n')

    def fresh_result(self) -> dict:
        return {'decisions': [], 'refused': [], 'deferred': []}

    def assert_no_member_snapshot(self, registry: dict) -> None:
        """§3.9.7-3: the snapshot a pass consumed must be the operator view."""
        self.assertEqual(
            [], member_leaks(registry),
            'member-owned registry rows leaked into a consolidation snapshot '
            '(§3.9.7-3: every snapshot load must apply operator_view)')


class PlanMergesMemberRows(MemberRowsTestBase):
    """plan_merges iterates every NAMED row (no kind filter) — pre-WP-10 the
    member row IS a merge candidate. §4: never a source/target."""

    def test_member_row_never_merge_source_or_target(self):
        self.write_registry(self.base_registry())
        snapshot = tc._fresh_registry(self.paths)  # §3.9.7-3 site
        merges, skipped = tc.plan_merges(snapshot, census={7: 5}, exempt={},
                                         paths=self.paths)
        # The member row (0 turns, name tokens 'ops hub' + '100') overlaps the
        # 5-turn operator area 1.0 — pre-WP-10 it merges INTO it.
        self.assertEqual(merges, [])
        self.assertNotIn(MEMBER_KEY, {m['source'] for m in merges} |
                         {m['target'] for m in merges} |
                         {s['topic'] for s in skipped})
        self.assert_no_member_snapshot(snapshot)


class FoldPassMemberRows(MemberRowsTestBase):
    """§4: the member row stays hidden; no pointer is written into its brain;
    the fold decision never targets it."""

    def test_fold_never_touches_member_row(self):
        self.write_registry(self.base_registry())
        self.write_bucket_turns(['ops hub 100 filing this'])
        self.write_brain(MEMBER_KEY, '# Ops Hub (t-100)\n')
        member_brain = os.path.join(self.paths['topic_brains_dir'], MEMBER_KEY,
                                    'BRAIN.md')
        before = open(member_brain, 'rb').read()
        snapshot = tc._fresh_registry(self.paths)
        result = self.fresh_result()
        turns = [{'ts': NOW - timedelta(hours=1), 'message_id': 100,
                  'text': 'ops hub 100 filing this'}]
        tc._fold_pass(self.paths, snapshot, self.cfg, NOW, result, False,
                      BUCKET_KEY, 0, 'Miscellaneous', turns)
        # The pass ran: the fold landed on the operator area, never the member.
        self.assertTrue(decision_triples(result))
        self.assertNotIn(MEMBER_KEY, [d.get('to') for d in result['decisions']])
        # No pointer in the member brain; its bytes are unchanged.
        self.assertEqual(before, open(member_brain, 'rb').read())
        # The member row stays hidden in the FILE (a registry write happened
        # or not — its row must be byte-identical either way).
        member_json = self.registry_file_member_rows().get(MEMBER_KEY)
        self.assertIsNotNone(member_json)
        self.assertIn('"hidden": true', member_json)
        self.assertIn('"tenant": "t-100"', member_json)
        self.assert_no_member_snapshot(snapshot)


class HidePassMemberRows(MemberRowsTestBase):
    """§4: the hide pass runs (the operator seed area auto-hides) but never
    hides, shows or rewrites the member row."""

    def test_hide_never_touches_member_row(self):
        self.write_registry(self.base_registry(
            op_area_extra={'seed_id': 'health'}))
        self.append_audit_row({
            'ts': (NOW - timedelta(days=180)).isoformat(),
            'kind': 'migration', 'action': 'seed-installed',
            'from': None, 'to': OP_AREA_KEY})
        snapshot = tc._fresh_registry(self.paths)
        result = self.fresh_result()
        tc._hide_pass(self.paths, snapshot, self.cfg, NOW, result, False,
                      lambda key, days: 0)  # zero traffic: quiet area
        # The pass ran: the operator area auto-hid.
        self.assertIn(('area-hidden', OP_AREA_KEY, None),
                      decision_triples(result))
        # No decision names the member row.
        for d in result['decisions']:
            self.assertNotIn(MEMBER_KEY, (d.get('from'), d.get('to')))
        # The member row in the FILE is byte-identical (still hidden, still
        # tenant-stamped) — the run's registry write must not have touched it.
        member_json = self.registry_file_member_rows().get(MEMBER_KEY)
        self.assertEqual(json.dumps(member_row('Ops Hub', 't-100'),
                                    sort_keys=True), member_json)
        self.assert_no_member_snapshot(snapshot)


class RenamePassMemberRows(MemberRowsTestBase):
    """§4: the rename pass runs (the operator row gets the mechanical Title
    fix) but the member row's name is unchanged."""

    def test_rename_never_touches_member_row(self):
        self.write_registry(self.base_registry(op_area_extra={'name': 'ops hub'}))
        snapshot = tc._fresh_registry(self.paths)
        result = self.fresh_result()
        tc._rename_pass(self.paths, snapshot, NOW, result, False)
        # The pass ran: the operator row got the mechanical rename.
        self.assertIn(('area-renamed', OP_AREA_KEY, None),
                      decision_triples(result))
        # No decision names the member row.
        for d in result['decisions']:
            self.assertNotIn(MEMBER_KEY, (d.get('from'), d.get('to')))
        # The member row's name in the FILE is unchanged (the ` (t-<id>)`
        # suffix survives byte-for-byte).
        member_json = self.registry_file_member_rows().get(MEMBER_KEY)
        self.assertIn('"Ops Hub (t-100)"', member_json)
        self.assert_no_member_snapshot(snapshot)


class StructuralCandidatesMemberRows(MemberRowsTestBase):
    """§4: split/merge/retire never derive a candidate for the member row.
    Two chained runs so the operator row's retire candidate clears cadence —
    proving candidates DO derive while the member row stays invisible."""

    def test_structural_never_candidates_member_row(self):
        self.write_registry(self.base_registry())
        snapshot = tc._fresh_registry(self.paths)
        observed: dict = {}
        candidates: list = []
        for _ in range(2):
            found, observed = tc._structural_candidates(
                self.paths, snapshot, self.cfg, NOW, {}, [], BUCKET_KEY, 0,
                [], observed, lambda key, days: [])
            candidates.extend(found)
        # The pass derived candidates: the quiet, brainless operator area
        # retires on the second run.
        self.assertIn('retire:0_7', {c['fingerprint'] for c in candidates})
        # No candidate touches or fingerprints the member row.
        for c in candidates:
            self.assertNotIn(MEMBER_KEY, c.get('touched', []))
            self.assertNotIn(MEMBER_KEY2, c.get('touched', []))
            self.assertNotIn(f'retire:{MEMBER_KEY}', c['fingerprint'])
        self.assert_no_member_snapshot(snapshot)


class AddCoverageMemberRows(MemberRowsTestBase):
    """§4 add-coverage: the member row's name tokens match the bucket
    cluster, but the member row must not COVER the cluster (a covering area
    suppresses the add candidate as 'fold territory'). The add candidate
    firing proves the member row did not cover."""

    def test_member_row_does_not_cover_add_cluster(self):
        self.write_registry(self.base_registry())
        snapshot = tc._fresh_registry(self.paths)
        # Five bucket turns whose tokens equal the MEMBER row's name tokens.
        turns = [{'ts': NOW - timedelta(hours=1), 'message_id': 100 + i,
                  'text': 'care circle 200'}
                 for i in range(5)]  # add_min_conversations = 5
        observed: dict = {}
        candidates: list = []
        for _ in range(2):
            found, observed = tc._structural_candidates(
                self.paths, snapshot, self.cfg, NOW, {}, turns,
                BUCKET_KEY, 0, [], observed, lambda key, days: [])
            candidates.extend(found)
        # The cluster {care, circle, 200} matched the MEMBER row's name
        # tokens exactly — and the add candidate still fired (runs: 2).
        self.assertIn('add', {c['kind'] for c in candidates})
        add = [c for c in candidates if c['kind'] == 'add'][0]
        self.assertEqual({'care', 'circle', '200'}, add['tokens'])
        # No candidate touches the member row.
        for c in candidates:
            self.assertNotIn(MEMBER_KEY, c.get('touched', []))
            self.assertNotIn(MEMBER_KEY2, c.get('touched', []))
        self.assert_no_member_snapshot(snapshot)


class AdoptPwaLaneAreasMemberRows(MemberRowsTestBase):
    """§4: a member lane is never adopted into another chat's area identity;
    a non-member lane with the same name still adopts."""

    def test_adopt_skips_member_lane(self):
        registry = {'0': {
            '0': {'name': 'Miscellaneous', 'kind': 'bucket'},
            '9': member_row('Care Circle', 't-200'),   # 0_9, the member lane
            '6': {'name': 'Care Circle (t-200)', 'channel': 'pwa'},
        }, '5': {
            '2': {'name': 'Care Circle (t-200)', 'channel': 'telegram'},
        }}
        self.write_registry(registry)
        snapshot = tc._fresh_registry(self.paths)
        stamped = tc.adopt_pwa_lane_areas(snapshot)
        # Only the real lane (0_6) adopted — never the member row (0_9).
        self.assertEqual([('0_6', '5_2')],
                         [(s['key'], s['area_id']) for s in stamped])
        self.assertNotIn(MEMBER_KEY2, [s['key'] for s in stamped])
        self.assert_no_member_snapshot(snapshot)


class SuccessorForDeadTopicMemberRows(MemberRowsTestBase):
    """§4: the member row is never a dead topic's successor — and its
    presence does not break the live successor's resolution."""

    def test_member_never_successor(self):
        registry = {'-100': {
            '7': {'name': 'Ops Hub', 'channel': 'telegram'},  # dead row
        }, '0': {
            '0': {'name': 'Miscellaneous', 'kind': 'bucket'},
            '4': member_row('Ops Hub', 't-100'),          # 0_4, member row
            '8': {'name': 'Ops Hub', 'channel': 'pwa'},   # 0_8, live successor
        }}
        self.write_registry(registry)
        snapshot = tc._fresh_registry(self.paths)
        successor = tc.successor_for_dead_topic(snapshot, '-100_7')
        self.assertIsNotNone(successor)
        self.assertEqual('0_8', successor[0])  # never the member row
        self.assert_no_member_snapshot(snapshot)


class ExistingThreadForNameMemberRows(MemberRowsTestBase):
    """§3.9.7-6 (defense in depth): the name-collision lookup skips member
    rows even when handed a raw registry; operator rows still resolve."""

    def test_lookup_skips_member_row_but_resolves_operator(self):
        raw = {'0': {
            MEMBER_KEY: member_row('Ops Hub', 't-100'),
            OP_AREA_KEY: {'name': 'Ops Hub', 'channel': 'pwa'},
        }}
        # Pre-WP-10 this returns 4 — the member row answers as an owner.
        self.assertIsNone(
            tc._existing_thread_for_name(raw, '0', 'Ops Hub (t-100)'))
        # The operator row still resolves (case-insensitive), pre and post.
        self.assertEqual(
            7, tc._existing_thread_for_name(raw, '0', 'ops hub'))
        self.assertIsNone(
            tc._existing_thread_for_name(raw, '0', 'Missing Topic'))


class WriteFunnelMemberRows(MemberRowsTestBase):
    """§3.9.7-4: the write funnel refuses any mutate that changes a
    member-owned row — and writes nothing when it does."""

    def test_mutate_editing_member_row_raises_and_writes_nothing(self):
        self.write_registry(self.base_registry())
        path = self.paths['topic_names']
        before = open(path, 'rb').read()

        def hijack(fresh: dict) -> None:
            fresh['0'][MEMBER_KEY[2:]]['name'] = 'Hijacked (t-100)'

        with self.assertRaises(RuntimeError):
            tc.update_registry_locked(path, hijack)
        self.assertEqual(before, open(path, 'rb').read())

    def test_mutate_touching_only_operator_rows_writes(self):
        self.write_registry(self.base_registry())
        path = self.paths['topic_names']

        def rename_operator(fresh: dict) -> None:
            fresh['0']['7']['name'] = 'Ops Hub Renamed'

        written = tc.update_registry_locked(path, rename_operator)
        self.assertEqual('Ops Hub Renamed', written['0']['7']['name'])
        # The member rows survived the write, byte-identical.
        self.assertEqual(
            {MEMBER_KEY: json.dumps(member_row('Ops Hub', 't-100'),
                                    sort_keys=True),
             MEMBER_KEY2: json.dumps(member_row('Care Circle', 't-200'),
                                     sort_keys=True)},
            self.registry_file_member_rows())


class LedgerAreaConversationsMemberRows(MemberRowsTestBase):
    """§3.9.7-5 (X24): with a tenants.role column the ledger reader counts
    operator-owned tasks only; without it, the legacy unfiltered SELECT."""

    def _make_ledger(self, pa_home: str, with_role_column: bool) -> None:
        os.makedirs(os.path.join(pa_home, 'voice-inbox'), exist_ok=True)
        conn = sqlite3.connect(
            os.path.join(pa_home, 'voice-inbox', 'ledger.sqlite'))
        try:
            if with_role_column:
                conn.execute('CREATE TABLE tenants '
                             '(tenant_id TEXT PRIMARY KEY, role TEXT)')
                conn.execute("INSERT INTO tenants VALUES ('t-op', 'operator')")
                conn.execute("INSERT INTO tenants VALUES ('t-200', 'member')")
            else:
                conn.execute('CREATE TABLE tenants '
                             '(tenant_id TEXT PRIMARY KEY, display_name TEXT)')
                conn.execute("INSERT INTO tenants VALUES ('t-op', 'Operator')")
            conn.execute(
                'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, '
                'conversation_id TEXT, routed_to TEXT, request_text TEXT, '
                'updated_at TEXT, tenant_id TEXT)')
            ts = (NOW - timedelta(hours=1)).isoformat()
            conn.execute('INSERT INTO tasks VALUES '
                         "(?, ?, ?, ?, ?, ?)",
                         ('task-op', 'conv-op', '0_7', 'ops hub filing',
                          ts, 't-op'))
            conn.execute('INSERT INTO tasks VALUES '
                         "(?, ?, ?, ?, ?, ?)",
                         ('task-member', 'conv-member', '0_7', 'ops hub member',
                          ts, 't-200'))
            conn.commit()
        finally:
            conn.close()

    def test_with_role_column_counts_operator_tasks_only(self):
        self._make_ledger(self.pa_home, with_role_column=True)
        rows = tc.ledger_area_conversations(self.pa_home, OP_AREA_KEY, 30, NOW)
        # Pre-WP-10 the member-tenant task counts too; §3.9.7-5 filters it.
        self.assertEqual(['conv-op'], [cid for cid, _text in rows])

    def test_without_role_column_counts_all_tasks(self):
        self._make_ledger(self.pa_home, with_role_column=False)
        rows = tc.ledger_area_conversations(self.pa_home, OP_AREA_KEY, 30, NOW)
        self.assertEqual(['conv-member', 'conv-op'],
                         [cid for cid, _text in rows])


class CmdTaxonomyEndToEndMemberRows(MemberRowsTestBase):
    """§4 END-TO-END: `cmd_taxonomy --yes` over a home with two members' rows
    leaves the member rows byte-identical and produces the SAME operator
    decision list as the identical run without member rows — and the
    snapshot it fed the pass is the operator view (the red-first
    discriminator, captured live from the command path)."""

    def test_end_to_end_member_rows_byte_identical_and_decisions_equal(self):
        # Home A: the full fixture (two member rows). Home B: identical
        # registry WITHOUT member rows — the operator decision baseline.
        # A hidden operator area gives the fold pass a registry write to make
        # (un-hide), so byte-identity of the member rows is exercised for real.
        homes: dict = {}
        for name in ('a', 'b'):
            home = os.path.join(self.test_dir, f'home-{name}')
            os.makedirs(home, exist_ok=True)
            paths = tc.resolve_paths(home)
            tc.save_registry(paths['topic_names'], self.base_registry(
                op_area_extra={'hidden': True}, member_rows=(name == 'a')))
            lines = []
            for i, text in enumerate(['ops hub 100 filing',
                                      'care circle 200 filing']):
                lines.append(json.dumps({
                    'role': 'user', 'thread_id': 0, 'message_id': 200 + i,
                    'timestamp': (NOW - timedelta(hours=1)).isoformat(),
                    'text': text}))
            with open(paths['conversation_history'], 'w', encoding='utf-8') as f:
                f.write('\n'.join(lines) + '\n')
            homes[name] = home

        real = tc.run_taxonomy_pass
        captured: dict = {}

        def spy(paths, registry, cfg, now, dry_run, census=None):
            result = real(paths, registry, cfg, now, dry_run, census=census)
            captured['registry'] = registry
            captured['result'] = result
            return result

        snapshots: dict = {}
        triples: dict = {}
        member_before: dict = {}
        for name, home in homes.items():
            os.environ['PA_HOME'] = home
            if name == 'a':
                member_before = self.registry_file_member_rows(home)
            with mock.patch.object(tc, 'run_taxonomy_pass', spy):
                rc = tc.cmd_taxonomy(argparse.Namespace(undo=None, yes=True))
            self.assertEqual(0, rc)
            snapshots[name] = captured['registry']
            triples[name] = decision_triples(captured['result'])

        # The snapshot cmd_taxonomy fed the pass carries no member row
        # (§3.9.7-3 — the red-first discriminator on the real command path).
        self.assert_no_member_snapshot(snapshots['a'])

        # Member rows in the FILE are byte-identical after the run.
        self.assertEqual(member_before,
                         self.registry_file_member_rows(homes['a']))

        # Decisions fired (the folds matched both operator areas) and the
        # operator decision list equals the run without member rows.
        self.assertTrue(triples['a'])
        self.assertEqual(triples['b'], triples['a'])
        for action, frm, to in triples['a']:
            self.assertNotIn(MEMBER_KEY, (frm, to))
            self.assertNotIn(MEMBER_KEY2, (frm, to))


if __name__ == '__main__':
    unittest.main()
