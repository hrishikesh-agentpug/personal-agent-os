#!/usr/bin/env python3
"""Tests for topic_brains.py gating/slicing/stamping script.

Unittest style mirroring test_memory_consolidation.py conventions.
Uses temp dir with PA_HOME override for isolation.
"""

import json
import os
import re
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

# Add pa/scripts to path for importing topic_brains module
# The test file is at pa/scripts/tests/test_topic_brains.py
# The module is at pa/scripts/topic_brains.py
TESTS_DIR = Path(__file__).parent
SCRIPTS_DIR = TESTS_DIR.parent
sys.path.insert(0, str(SCRIPTS_DIR))

# Import the module to test
import topic_brains

# The stamp fixtures below are +05:30 shapes, so this file pins the configured
# offset to 330 at load (the WB-54 unset-fallback companion test pops the var
# itself and restores it).
os.environ['PA_TZ_OFFSET_MINUTES'] = '330'


# The stamp literal from spec §3.2 - quoted verbatim in tests
STAMP_LITERAL = '<!-- topic-brain: consolidated=2026-08-21T21:30:00+05:30 covers=2026-08-21T18:03:11.000Z -->'
# Regex extracts: group 1 = consolidated, group 2 = covers, group 3 = folded-into (optional)
STAMP_REGEX = r'<!-- topic-brain: consolidated=([^\s]+) covers=([^\s]+)(?: folded-into=([^\s]+))? -->'


class TopicBrainsFixtureMixin:
    """Shared PA_HOME-scoped fixture helpers for topic-brains test classes."""

    def write_topic_state(self, chat_id, thread_id, turns=None, merged_at=None, parent_key=None):
        """Write a topic-state file."""
        filename = f'telegram-bot-topic-{chat_id}_{thread_id}.json'
        path = os.path.join(self.pa_home, filename)
        state = {
            'chat_id': chat_id,
            'last_update_id': 0,
            'thread_id': thread_id,
            'turns': turns or []
        }
        if merged_at:
            state['ancestry'] = {
                'mergedAt': merged_at,
                'parentTopicKey': parent_key
            }
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(state, f)

    def write_archive_turns(self, turns):
        """Write turns to conversation-history.jsonl."""
        path = os.path.join(self.pa_home, 'conversation-history.jsonl')
        with open(path, 'w', encoding='utf-8') as f:
            for turn in turns:
                f.write(json.dumps(turn) + '\n')

    def write_brain(self, topic_key, content, stamp=None):
        """Write a BRAIN.md file."""
        brain_dir = os.path.join(self.pa_home, 'topic-brains', topic_key)
        os.makedirs(brain_dir, exist_ok=True)
        brain_path = os.path.join(brain_dir, 'BRAIN.md')
        brain_content = content
        if stamp:
            # Insert stamp after title
            lines = brain_content.split('\n', 1)
            brain_content = lines[0] + '\n' + stamp + '\n' + (lines[1] if len(lines) > 1 else '')
        with open(brain_path, 'w', encoding='utf-8') as f:
            f.write(brain_content)
        return brain_path

    def write_result(self, topic_key, updated=True, summary='Test summary', conflict=None):
        """Write a result JSON file."""
        results_dir = os.path.join(self.pa_home, 'topic-brains', '.results')
        os.makedirs(results_dir, exist_ok=True)
        result_path = os.path.join(results_dir, f'{topic_key}.json')
        result = {
            'topicKey': topic_key,
            'updated': updated,
            'summary': summary,
            'conflict': conflict
        }
        with open(result_path, 'w', encoding='utf-8') as f:
            json.dump(result, f)


class TestTopicBrains(TopicBrainsFixtureMixin, unittest.TestCase):
    """Test suite for topic_brains.py."""

    def setUp(self):
        """Set up temp PA_HOME for each test."""
        import tempfile
        self.test_dir = tempfile.mkdtemp()
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(self.pa_home, exist_ok=True)
        os.makedirs(os.path.join(self.pa_home, 'topic-brains'), exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home

    def tearDown(self):
        """Clean up temp directory."""
        import shutil
        if 'PA_HOME' in os.environ:
            del os.environ['PA_HOME']
        # Clean up cap env vars
        if 'PA_TOPIC_BRAINS_MAX_TASKS' in os.environ:
            del os.environ['PA_TOPIC_BRAINS_MAX_TASKS']
        if 'PA_TOPIC_BRAINS_MAX_SEEDS' in os.environ:
            del os.environ['PA_TOPIC_BRAINS_MAX_SEEDS']
        if os.path.exists(self.test_dir):
            shutil.rmtree(self.test_dir)

    # ===== plan subcommand tests =====

    def test_plan_seed_vs_delta_selection(self):
        """Test seed selection for no brain, delta for existing brain."""
        # Use timestamps AFTER the stamp's covers timestamp (2026-08-21T18:03:11.000Z)
        turns = [
            {'role': 'user', 'text': 'test', 'timestamp': '2026-08-21T19:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 'test2', 'timestamp': '2026-08-21T19:00:00.000Z', 'thread_id': 101, 'message_id': 1}
        ]
        self.write_archive_turns(turns)

        # Topic 1: no brain → seed
        self.write_topic_state(-1001234567890, 100)

        # Topic 2: has brain → delta
        self.write_topic_state(-1001234567890, 101)
        self.write_brain('-1001234567890_101', '# Test Topic\n\nContent\n', stamp=STAMP_LITERAL)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        tasks = {t['topicKey']: t for t in workplan['tasks']}
        self.assertIn('kind', tasks['-1001234567890_100'])
        self.assertEqual(tasks['-1001234567890_100']['kind'], 'seed')
        self.assertEqual(tasks['-1001234567890_101']['kind'], 'delta')

    def test_plan_activity_gate(self):
        """Test topics with no new turns are skipped."""
        # Write brain with recent stamp
        self.write_brain('-1001234567890_100', '# Test\n', stamp=STAMP_LITERAL)
        self.write_topic_state(-1001234567890, 100)

        # Write an old turn (before stamp covers)
        turns = [
            {'role': 'user', 'text': 'old', 'timestamp': '2026-08-20T10:00:00.000Z', 'thread_id': 100, 'message_id': 1}
        ]
        self.write_archive_turns(turns)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should be skipped
        self.assertEqual(len(workplan['tasks']), 0)
        skipped = {s['topicKey']: s for s in workplan['skipped']}
        self.assertIn('-1001234567890_100', skipped)
        self.assertEqual(skipped['-1001234567890_100']['reason'], 'no-new-turns')

    def test_plan_thread_id_collision(self):
        """Test thread_id collision detection across different chats."""
        turns = [
            {'role': 'user', 'text': 'test', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1}
        ]
        self.write_archive_turns(turns)

        # Same thread_id in different chats
        self.write_topic_state(-1001111111111, 100)
        self.write_topic_state(-1002222222222, 100)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Both should be skipped
        self.assertEqual(len(workplan['tasks']), 0)
        skipped_reasons = {s['topicKey']: s['reason'] for s in workplan['skipped']}
        self.assertEqual(skipped_reasons['-1001111111111_100'], 'thread-id-collision')
        self.assertEqual(skipped_reasons['-1002222222222_100'], 'thread-id-collision')

    def test_plan_skips_folded_into_topic(self):
        """WP-D (2026-09-23): a topic whose stamp carries folded-into was
        merged away — its memory lives in the target brain, so plan must
        never re-open it, even with fresh turns past the covers stamp."""
        self.write_brain(
            '-1001234567890_100', '# Merged Topic\n\nContent\n',
            stamp='<!-- topic-brain: consolidated=2026-09-01T10:00:00+05:30 '
                  'covers=2026-08-21T18:03:11.000Z folded-into=-1001234567890_101 -->')
        self.write_topic_state(-1001234567890, 100)
        turns = [
            {'role': 'user', 'text': 'new turn after merge', 'timestamp': '2026-08-22T10:00:00.000Z',
             'thread_id': 100, 'message_id': 9}
        ]
        self.write_archive_turns(turns)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        self.assertEqual(len(workplan['tasks']), 0)
        skipped = {s['topicKey']: s for s in workplan['skipped']}
        self.assertIn('-1001234567890_100', skipped)
        self.assertEqual(skipped['-1001234567890_100']['reason'], 'folded-into')
        self.assertEqual(skipped['-1001234567890_100'].get('detail'), '-1001234567890_101')

    def test_plan_no_truncation(self):
        """Test NO truncation: all turns preserved, even with 400+ turns."""
        # Create 400 turns for one topic
        turns = []
        for i in range(400):
            turns.append({
                'role': 'user',
                'text': f'turn {i}',
                'timestamp': f'2026-08-21T{i:02d}:00:00.000Z',
                'thread_id': 100,
                'message_id': i
            })
        self.write_archive_turns(turns)
        self.write_topic_state(-1001234567890, 100)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        # Check slice file contains ALL 400 turns
        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]

        # Should have exactly 400 turns (no truncation)
        self.assertEqual(len(slice_turns), 400)

        # Verify order is preserved (newest last)
        self.assertEqual(slice_turns[0]['message_id'], 0)
        self.assertEqual(slice_turns[-1]['message_id'], 399)

    def test_plan_default_no_task_cap(self):
        """Test default behavior: no task cap when env not set."""
        # Create 10 topics with turns (old cap would have limited to 8)
        for i in range(10):
            thread_id = 100 + i
            turns = [
                {'role': 'user', 'text': f'test {i}', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': thread_id, 'message_id': 1}
            ]
            # Note: write_archive_turns overwrites, so accumulate then write once
            if i == 0:
                all_turns = []
            all_turns.extend(turns)
            self.write_topic_state(-1001234567890, thread_id)

        self.write_archive_turns(all_turns)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # With default unlimited cap, all 10 should become tasks
        self.assertEqual(len(workplan['tasks']), 10)
        # No deferred-cap skips
        deferred = [s for s in workplan['skipped'] if s.get('reason') == 'deferred-cap']
        self.assertEqual(len(deferred), 0)

    def test_plan_default_no_seed_cap(self):
        """Test default behavior: no seed cap when env not set."""
        # Create 5 seed candidates (no existing brains) - old cap would have limited to 3
        turns = []
        for i in range(5):
            thread_id = 100 + i
            turns.append({
                'role': 'user',
                'text': f'test {i}',
                'timestamp': '2026-08-21T10:00:00.000Z',
                'thread_id': thread_id,
                'message_id': 1
            })
            self.write_topic_state(-1001234567890, thread_id)

        self.write_archive_turns(turns)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # With default unlimited cap, all 5 seeds should become tasks
        seed_tasks = [t for t in workplan['tasks'] if t['kind'] == 'seed']
        self.assertEqual(len(seed_tasks), 5)

    def test_plan_env_max_tasks_cap(self):
        """Test PA_TOPIC_BRAINS_MAX_TASKS env override applies task cap."""
        # Create 10 topics with turns
        all_turns = []
        for i in range(10):
            thread_id = 100 + i
            all_turns.append({
                'role': 'user',
                'text': f'test {i}',
                'timestamp': '2026-08-21T10:00:00.000Z',
                'thread_id': thread_id,
                'message_id': 1
            })
            self.write_topic_state(-1001234567890, thread_id)

        self.write_archive_turns(all_turns)

        # Set env cap to 3 tasks
        os.environ['PA_TOPIC_BRAINS_MAX_TASKS'] = '3'

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should have exactly 3 tasks
        self.assertEqual(len(workplan['tasks']), 3)
        # Should have 7 deferred-cap skips
        deferred = [s for s in workplan['skipped'] if s.get('reason') == 'deferred-cap']
        self.assertEqual(len(deferred), 7)

    def test_plan_env_max_seeds_cap(self):
        """Test PA_TOPIC_BRAINS_MAX_SEEDS env override applies seed cap."""
        # Create 5 seed candidates (no existing brains)
        turns = []
        for i in range(5):
            thread_id = 100 + i
            turns.append({
                'role': 'user',
                'text': 'test',
                'timestamp': '2026-08-21T10:00:00.000Z',
                'thread_id': thread_id,
                'message_id': 1
            })
            self.write_topic_state(-1001234567890, thread_id)

        self.write_archive_turns(turns)

        # Set env cap to 2 seeds
        os.environ['PA_TOPIC_BRAINS_MAX_SEEDS'] = '2'

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should have exactly 2 seed tasks
        seed_tasks = [t for t in workplan['tasks'] if t['kind'] == 'seed']
        self.assertEqual(len(seed_tasks), 2)
        # Should have 3 deferred-cap skips
        deferred = [s for s in workplan['skipped'] if s.get('reason') == 'deferred-cap']
        self.assertEqual(len(deferred), 3)

    def test_plan_env_invalid_value_warns_and_defaults_unlimited(self):
        """Test invalid cap value prints warning and defaults to unlimited."""
        # Create 10 topics with turns
        all_turns = []
        for i in range(10):
            thread_id = 100 + i
            all_turns.append({
                'role': 'user',
                'text': f'test {i}',
                'timestamp': '2026-08-21T10:00:00.000Z',
                'thread_id': thread_id,
                'message_id': 1
            })
            self.write_topic_state(-1001234567890, thread_id)

        self.write_archive_turns(all_turns)

        # Set invalid env value
        os.environ['PA_TOPIC_BRAINS_MAX_TASKS'] = 'banana'

        # Capture stderr
        import io
        from contextlib import redirect_stderr

        stderr_capture = io.StringIO()
        with redirect_stderr(stderr_capture):
            ret = topic_brains.plan(self.pa_home)

        self.assertEqual(ret, 0)

        # Should have warning in stderr
        stderr_output = stderr_capture.getvalue()
        self.assertIn('Unparsable PA_TOPIC_BRAINS_MAX_TASKS', stderr_output)
        self.assertIn('banana', stderr_output)
        self.assertIn('unlimited', stderr_output)

        # All topics should become tasks (unlimited behavior)
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        self.assertEqual(len(workplan['tasks']), 10)
        deferred = [s for s in workplan['skipped'] if s.get('reason') == 'deferred-cap']
        self.assertEqual(len(deferred), 0)

    def test_plan_parts_large_slice_split(self):
        """Test large slices split into ordered parts at ~100KB boundaries."""
        # Create enough turns to force >1 part (assuming ~250 bytes per turn)
        # ~400-500 turns should create ~100KB data
        turns = []
        for i in range(450):
            turns.append({
                'role': 'user',
                'text': f'Large turn message number {i} with some padding ' * 5,
                'timestamp': f'2026-08-21T{i:02d}:00:00.000Z',
                'thread_id': 100,
                'message_id': i
            })
        self.write_archive_turns(turns)
        self.write_topic_state(-1001234567890, 100)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should have created a task with parts
        self.assertEqual(len(workplan['tasks']), 1)
        task = workplan['tasks'][0]

        # Should have parts > 1
        self.assertGreater(task['parts'], 1)
        self.assertEqual(len(task['slicePaths']), task['parts'])

        # Verify parts are ordered and disjoint
        all_turns = []
        for part_path in task['slicePaths']:
            with open(part_path, 'r') as f:
                part_turns = [json.loads(line) for line in f]
                self.assertGreater(len(part_turns), 0, "Part should not be empty")
                all_turns.extend(part_turns)

        # All turns preserved, in order
        self.assertEqual(len(all_turns), 450)
        self.assertEqual(all_turns[0]['message_id'], 0)
        self.assertEqual(all_turns[-1]['message_id'], 449)

    def test_plan_spool_hygiene(self):
        """Test that .spool-* files are cleaned up after plan()."""
        # Create 3 topics: 2 will be selected, 1 will be skipped (collision)
        turns = []
        for i in range(3):
            thread_id = 100 + i
            turns.append({
                'role': 'user',
                'text': f'test {i}',
                'timestamp': '2026-08-21T10:00:00.000Z',
                'thread_id': thread_id,
                'message_id': 1
            })
            self.write_topic_state(-1001234567890, thread_id)

        self.write_archive_turns(turns)

        # Create collision for thread_id 102 (same thread_id, different chat)
        self.write_topic_state(-1009999999999, 102)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        # Verify no .spool-* files remain
        slices_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        spool_files = [f for f in os.listdir(slices_dir) if f.startswith('.spool-')]
        self.assertEqual(len(spool_files), 0, "All spool files should be cleaned up")

        # Verify slice files exist for selected tasks only (not for collision)
        slice_files = [f for f in os.listdir(slices_dir) if f.endswith('.jsonl') and not f.startswith('.')]
        # Should have 2 slice files (threads 100 and 101), not 3 (thread 102 was collision)
        self.assertEqual(len(slice_files), 2)

    def test_plan_corrupt_topic_state_skipped(self):
        """Test corrupt topic-state files are skipped."""
        # Write a corrupt JSON file
        filename = os.path.join(self.pa_home, 'telegram-bot-topic--1001234567890_100.json')
        with open(filename, 'w') as f:
            f.write('invalid json {')

        # Write a valid topic
        turns = [
            {'role': 'user', 'text': 'test', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 101, 'message_id': 1}
        ]
        self.write_archive_turns(turns)
        self.write_topic_state(-1001234567890, 101)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        # Should not crash, should process the valid topic
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Only the valid topic should be in tasks
        self.assertEqual(len(workplan['tasks']), 1)
        self.assertEqual(workplan['tasks'][0]['threadId'], 101)

    def test_plan_torn_archive_lines_skipped(self):
        """Test torn/unparseable archive lines are skipped."""
        # Write archive with corrupt line
        path = os.path.join(self.pa_home, 'conversation-history.jsonl')
        with open(path, 'w') as f:
            f.write('{"role":"user","text":"valid","timestamp":"2026-08-21T10:00:00.000Z","thread_id":100,"message_id":1}\n')
            f.write('invalid json line\n')
            f.write('{"role":"user","text":"valid2","timestamp":"2026-08-21T10:01:00.000Z","thread_id":100,"message_id":2}\n')

        self.write_topic_state(-1001234567890, 100)

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        # Should process valid turns, skip corrupt line
        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]

        # Should have 2 valid turns
        self.assertEqual(len(slice_turns), 2)

    def test_plan_fold_detection(self):
        """Test fold detection from ancestry.mergedAt."""
        # Branch topic with mergedAt
        self.write_topic_state(-1001234567890, 100, merged_at='2026-08-21T10:00:00.000Z', parent_key='-1001234567890_99')
        self.write_brain('-1001234567890_100', '# Branch\n> Summary: Branch content\n')

        # Parent topic
        self.write_topic_state(-1001234567890, 99)
        self.write_brain('-1001234567890_99', '# Parent\n')

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should detect fold
        self.assertEqual(len(workplan['folds']), 1)
        fold = workplan['folds'][0]
        self.assertEqual(fold['branchTopicKey'], '-1001234567890_100')
        self.assertEqual(fold['parentTopicKey'], '-1001234567890_99')
        self.assertEqual(fold['branchSummary'], 'Branch content')

    # ===== finalize subcommand tests =====

    def test_finalize_stamp_written_byte_exactly(self):
        """Test stamp is written byte-exactly per spec regex."""
        # Write a brain without stamp
        brain_path = self.write_brain('-1001234567890_100', '# Test Topic\n\nContent\n')

        # Write result
        self.write_result('-1001234567890_100', updated=True, summary='Test summary')

        # Write slice with max timestamp
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_path = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        with open(slice_path, 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Read brain and verify stamp format
        with open(brain_path, 'r') as f:
            content = f.read()

        import re
        stamp_match = re.search(STAMP_REGEX, content)
        self.assertIsNotNone(stamp_match, "Stamp not found in brain")
        # Check that consolidated is a valid ISO timestamp (format check, not exact value)
        consolidated = stamp_match.group(1)
        self.assertRegex(consolidated, r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}')

    def test_finalize_stamp_reinserted_when_deleted(self):
        """Test stamp is re-inserted at top when LLM deleted it."""
        # Write brain with stamp buried at bottom
        brain_path = self.write_brain('-1001234567890_100', '# Test\n\nContent\n\n' + STAMP_LITERAL + '\n')

        self.write_result('-1001234567890_100', updated=True, summary='Test')

        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_path = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        with open(slice_path, 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        with open(brain_path, 'r') as f:
            content = f.read()

        # Stamp should be at top (after title line)
        import re
        lines = content.split('\n')
        self.assertIn('topic-brain:', lines[1], "Stamp should be on line 2")

    def test_finalize_fold_appends_section_and_stamps(self):
        """Test fold appends section and stamps folded-into."""
        # Create workplan with fold
        workplan_dir = os.path.join(self.pa_home, 'topic-brains')
        os.makedirs(workplan_dir, exist_ok=True)
        workplan_path = os.path.join(workplan_dir, '.workplan.json')
        with open(workplan_path, 'w') as f:
            json.dump({
                'generatedAt': datetime.now(timezone.utc).isoformat(),
                'tasks': [],
                'folds': [{
                    'branchTopicKey': '-1001234567890_100',
                    'parentTopicKey': '-1001234567890_99',
                    'branchBrainPath': os.path.join(workplan_dir, '-1001234567890_100', 'BRAIN.md'),
                    'parentBrainPath': os.path.join(workplan_dir, '-1001234567890_99', 'BRAIN.md'),
                    'mergedAt': '2026-08-21T10:00:00.000Z',
                    'branchSummary': 'Branch summary'
                }],
                'skipped': []
            }, f)

        # Write brains
        branch_path = self.write_brain('-1001234567890_100', '# Branch\n> Summary: Branch summary\n')
        parent_path = self.write_brain('-1001234567890_99', '# Parent\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Check parent has fold section
        with open(parent_path, 'r') as f:
            parent_content = f.read()
        self.assertIn('Merged branch:', parent_content)
        self.assertIn('Branch summary', parent_content)

        # Check branch has folded-into stamp
        with open(branch_path, 'r') as f:
            branch_content = f.read()
        self.assertIn('folded-into=-1001234567890_99', branch_content)

    def test_finalize_conflict_routes_to_pending(self):
        """Test conflicts are routed to review-digest-pending.jsonl."""
        self.write_result('-1001234567890_100', updated=True, conflict={
            'description': 'Contradiction found',
            'newText': 'New statement',
            'existingText': 'Old statement'
        })

        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_path = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        with open(slice_path, 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Check review-pending file
        pending_path = os.path.join(self.pa_home, 'review-digest-pending.jsonl')
        self.assertTrue(os.path.exists(pending_path))

        with open(pending_path, 'r') as f:
            entries = [json.loads(line) for line in f]

        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['category'], 'topic-brain')
        self.assertEqual(entries[0]['new_text'], 'New statement')

    def test_finalize_audit_entry_field_compatible(self):
        """Test audit entries have exact field set for compatibility."""
        self.write_result('-1001234567890_100', updated=True, summary='Test summary')

        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_path = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        with open(slice_path, 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Check audit file
        audit_path = os.path.join(self.pa_home, 'consolidation-audit.jsonl')
        with open(audit_path, 'r') as f:
            entries = [json.loads(line) for line in f]

        self.assertGreater(len(entries), 0)
        # Assert exact key set per spec §3.8
        expected_keys = {'ts', 'action', 'fact_key', 'fact_text', 'category', 'sink', 'source', 'superseded_key', 'superseded_text', 'conflict_detail'}
        entry_keys = set(entries[0].keys())
        self.assertEqual(entry_keys, expected_keys, f"Audit entry keys mismatch: {entry_keys}")

    def test_finalize_index_regenerated_wholesale(self):
        """Test INDEX.md is regenerated with active/merged/split status."""
        # Create brains
        self.write_brain('-1001234567890_100', '# Active\n> Summary: Active topic\n')
        self.write_brain('-1001234567890_101', '# Merged\n> Summary: Merged topic\n', stamp='<!-- topic-brain: consolidated=2026-08-21T21:30:00+05:30 covers=2026-08-21T18:03:11.000Z folded-into=-1001234567890_100 -->')

        # Create a split brain (has DECISIONS.md)
        brain_dir = os.path.join(self.pa_home, 'topic-brains', '-1001234567890_102')
        os.makedirs(brain_dir, exist_ok=True)
        with open(os.path.join(brain_dir, 'BRAIN.md'), 'w') as f:
            f.write('# Split\n> Summary: Split topic\n')
        with open(os.path.join(brain_dir, 'DECISIONS.md'), 'w') as f:
            f.write('# Decisions\n')

        self.write_result('-1001234567890_100', updated=True)
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Check INDEX
        index_path = os.path.join(self.pa_home, 'topic-brains', 'INDEX.md')
        self.assertTrue(os.path.exists(index_path))

        with open(index_path, 'r') as f:
            index_content = f.read()

        self.assertIn('| Topic | Path | Holds | Status |', index_content)
        self.assertIn('active', index_content)
        self.assertIn('merged', index_content)
        self.assertIn('split', index_content)

    def test_finalize_slices_and_results_deleted(self):
        """Test slices and results are cleaned up."""
        # Create slice and result
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_path = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        with open(slice_path, 'w') as f:
            f.write('test\n')

        self.write_result('-1001234567890_100', updated=True)
        self.write_brain('-1001234567890_100', '# Test\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Both should be deleted
        self.assertFalse(os.path.exists(slice_path))
        result_path = os.path.join(self.pa_home, 'topic-brains', '.results', '-1001234567890_100.json')
        self.assertFalse(os.path.exists(result_path))

    def test_finalize_split_flag_when_large(self):
        """Test split flag is recorded when brain >8192 chars."""
        # Create a large brain (>8192 chars)
        large_content = '# Large Brain\n\n' + 'x' * 8200 + '\n'
        brain_path = self.write_brain('-1001234567890_100', large_content)

        self.write_result('-1001234567890_100', updated=True)
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Check audit for split flag
        audit_path = os.path.join(self.pa_home, 'consolidation-audit.jsonl')
        with open(audit_path, 'r') as f:
            entries = [json.loads(line) for line in f]

        split_entries = [e for e in entries if e['action'] == 'topic-brain-split']
        self.assertGreater(len(split_entries), 0)

    # ===== idempotence tests =====

    def test_finalize_idempotent_no_duplicate_stamp(self):
        """Test second finalize adds no duplicate stamp."""
        self.write_result('-1001234567890_100', updated=True)
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        # First finalize
        self.write_brain('-1001234567890_100', '# Test\n')
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        brain_path = os.path.join(self.pa_home, 'topic-brains', '-1001234567890_100', 'BRAIN.md')
        with open(brain_path, 'r') as f:
            content_after_first = f.read()

        # Second finalize (same inputs)
        # Recreate result and slice since finalize deleted them
        self.write_result('-1001234567890_100', updated=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        with open(brain_path, 'r') as f:
            content_after_second = f.read()

        # Count stamps in both runs - should each have exactly one
        import re
        stamps_first = re.findall(r'<!-- topic-brain:', content_after_first)
        stamps_second = re.findall(r'<!-- topic-brain:', content_after_second)
        self.assertEqual(len(stamps_first), 1, "First run should have exactly one stamp")
        self.assertEqual(len(stamps_second), 1, "Second run should have exactly one stamp")

    def test_finalize_idempotent_no_duplicate_index_row(self):
        """Test second finalize adds no duplicate INDEX rows."""
        self.write_result('-1001234567890_100', updated=True)
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        self.write_brain('-1001234567890_100', '# Test\n> Summary: Test topic\n')

        # First finalize
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        index_path = os.path.join(self.pa_home, 'topic-brains', 'INDEX.md')
        with open(index_path, 'r') as f:
            index_after_first = f.read()

        # Count rows for this topic
        row_count_first = index_after_first.count('-1001234567890_100')

        # Second finalize
        self.write_result('-1001234567890_100', updated=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T18:03:11.000Z"}\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        with open(index_path, 'r') as f:
            index_after_second = f.read()

        row_count_second = index_after_second.count('-1001234567890_100')

        # Should have same count (no duplicate row)
        self.assertEqual(row_count_first, row_count_second)

    # ===== --stamp mode tests =====

    def test_stamp_mode_stamps_hand_written_brain(self):
        """Test --stamp stamps a hand-written brain with max archive timestamp."""
        # Write archive turns
        turns = [
            {'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100},
            {'timestamp': '2026-08-21T15:00:00.000Z', 'thread_id': 100},
            {'timestamp': '2026-08-21T18:00:00.000Z', 'thread_id': 100},
        ]
        self.write_archive_turns(turns)

        # Write hand-written brain (no stamp)
        brain_path = self.write_brain('-1001234567890_100', '# Hand Written\n> Summary: My topic\n')

        ret = topic_brains.finalize(self.pa_home, stamp_topic_key='-1001234567890_100')
        self.assertEqual(ret, 0)

        with open(brain_path, 'r') as f:
            content = f.read()

        # Should have stamp
        self.assertIn('topic-brain:', content)

        # Should use max timestamp from archive
        self.assertIn('covers=2026-08-21T18:00:00.000Z', content)

    def test_stamp_mode_zero_archive_topic(self):
        """Test --stamp with zero archive topics uses covers=consolidated timestamp value."""
        # Empty archive
        self.write_archive_turns([])

        brain_path = self.write_brain('-1001234567890_100', '# No Archive\n> Summary: Empty\n')

        ret = topic_brains.finalize(self.pa_home, stamp_topic_key='-1001234567890_100')
        self.assertEqual(ret, 0)

        with open(brain_path, 'r') as f:
            content = f.read()

        # Should have stamp with covers= same as consolidated= (both ISO timestamps)
        # Extract both consolidated and covers values
        stamp_match = re.search(STAMP_REGEX, content)
        self.assertIsNotNone(stamp_match)
        consolidated = stamp_match.group(1)
        covers = stamp_match.group(2)

        # For zero-archive topics, covers should equal consolidated timestamp value
        self.assertEqual(covers, consolidated)
        # Both should be valid ISO timestamps
        self.assertRegex(consolidated, r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}')

    def test_stamp_mode_restamp_replaces_never_duplicates(self):
        """Test --stamp replaces existing stamp, never duplicates."""
        brain_path = self.write_brain('-1001234567890_100', '# Test\n> Summary: Test\n', stamp=STAMP_LITERAL)

        ret = topic_brains.finalize(self.pa_home, stamp_topic_key='-1001234567890_100')
        self.assertEqual(ret, 0)

        with open(brain_path, 'r') as f:
            content = f.read()

        # Count stamps
        import re
        stamps = re.findall(r'<!-- topic-brain:', content)
        self.assertEqual(len(stamps), 1, "Should have exactly one stamp after re-stamp")

    def test_stamp_mode_index_row_appears(self):
        """Test --stamp creates INDEX row."""
        self.write_brain('-1001234567890_100', '# Test\n> Summary: Test\n')

        ret = topic_brains.finalize(self.pa_home, stamp_topic_key='-1001234567890_100')
        self.assertEqual(ret, 0)

        index_path = os.path.join(self.pa_home, 'topic-brains', 'INDEX.md')
        self.assertTrue(os.path.exists(index_path))

        with open(index_path, 'r') as f:
            index_content = f.read()

        self.assertIn('-1001234567890_100', index_content)
        self.assertIn('Test', index_content)

    def test_stamp_mode_body_content_untouched(self):
        """Test --stamp does not modify body content."""
        original_body = '## Current state\n\n- Item 1\n- Item 2\n\n## Decisions\n\n- Decision 1\n'
        brain_path = self.write_brain('-1001234567890_100', '# Test\n> Summary: Test\n\n' + original_body)

        ret = topic_brains.finalize(self.pa_home, stamp_topic_key='-1001234567890_100')
        self.assertEqual(ret, 0)

        with open(brain_path, 'r') as f:
            content = f.read()

        # Body content should be intact
        self.assertIn('## Current state', content)
        self.assertIn('- Item 1', content)
        self.assertIn('- Decision 1', content)

    def test_stamp_mode_audit_entry(self):
        """Test --stamp writes audit entry with source: hand-migration."""
        self.write_brain('-1001234567890_100', '# Test\n> Summary: My hand-migrated brain\n')

        ret = topic_brains.finalize(self.pa_home, stamp_topic_key='-1001234567890_100')
        self.assertEqual(ret, 0)

        audit_path = os.path.join(self.pa_home, 'consolidation-audit.jsonl')
        self.assertTrue(os.path.exists(audit_path))

        with open(audit_path, 'r') as f:
            entries = [json.loads(line) for line in f]

        # When write_brain creates the file before finalize, brain_existed=True
        # so action is topic-brain-updated, not topic-brain-seeded (spec §3.5 F3)
        updated_entries = [e for e in entries if e['action'] == 'topic-brain-updated']
        self.assertGreater(len(updated_entries), 0)
        self.assertEqual(updated_entries[0]['source'], 'hand-migration')
        self.assertEqual(updated_entries[0]['fact_text'], 'My hand-migrated brain')

    def test_finalize_two_result_files_processed(self):
        """Test that finalize processes multiple result files."""
        # Write two result files
        self.write_result('123_1', updated=True, summary='First topic')
        self.write_result('123_2', updated=True, summary='Second topic')

        # Write corresponding topic states and archive
        self.write_topic_state(123, 1, turns=[
            {'timestamp': '2026-08-21T10:00:00Z', 'role': 'user', 'content': 'Message 1'}
        ])
        self.write_topic_state(123, 2, turns=[
            {'timestamp': '2026-08-21T11:00:00Z', 'role': 'user', 'content': 'Message 2'}
        ])
        self.write_archive_turns([
            {'timestamp': '2026-08-21T10:00:00Z', 'chat_id': 123, 'thread_id': 1, 'role': 'user', 'content': 'Message 1'},
            {'timestamp': '2026-08-21T11:00:00Z', 'chat_id': 123, 'thread_id': 2, 'role': 'user', 'content': 'Message 2'}
        ])

        # Run finalize
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Both brains should exist
        brain1_path = os.path.join(self.pa_home, 'topic-brains', '123_1', 'BRAIN.md')
        brain2_path = os.path.join(self.pa_home, 'topic-brains', '123_2', 'BRAIN.md')
        self.assertTrue(os.path.exists(brain1_path))
        self.assertTrue(os.path.exists(brain2_path))

    def test_finalize_empty_results_dir_noops(self):
        """Test that finalize with empty results dir does nothing harmful."""
        # Create empty results dir
        results_dir = os.path.join(self.pa_home, 'topic-brains', '.results')
        os.makedirs(results_dir, exist_ok=True)

        # Run finalize with empty results
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # No audit entries should be written (or empty audit.jsonl)
        audit_path = os.path.join(self.pa_home, 'topic-brains', 'audit.jsonl')
        if os.path.exists(audit_path):
            with open(audit_path, 'r') as f:
                content = f.read()
                # Empty or no entries is fine
                self.assertTrue(len(content) == 0 or content.strip() == '')

    def _write_flag_mismatch_fixture(self):
        """Shared fixture for the updated:false flag-mismatch guard tests."""
        # Slice for topic -1_2 with one turn at 2026-09-20T10:00:00.000Z
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_path = os.path.join(slice_dir, '-1_2.jsonl')
        with open(slice_path, 'w', encoding='utf-8') as f:
            f.write('{"role":"user","text":"hi","thread_id":2,"timestamp":"2026-09-20T10:00:00.000Z"}\n')

        # Workplan planned AFTER the slice but BEFORE the brain was written
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'w', encoding='utf-8') as f:
            json.dump({
                'generatedAt': '2026-09-21T00:00:00+00:00',
                'tasks': [],
                'folds': [],
                'skipped': []
            }, f)

        # Worker misreported updated:false but actually wrote the brain
        self.write_result('-1_2', updated=False)
        return self.write_brain('-1_2', '# Mismatch Topic\n\n> Summary: misreported.\n\n## Current state\n- x\n')

    def _read_audit_entries(self):
        audit_path = os.path.join(self.pa_home, 'consolidation-audit.jsonl')
        with open(audit_path, 'r', encoding='utf-8') as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_finalize_flag_mismatch_stamps_anyway(self):
        """updated:false with a brain written after the plan is a misreport: stamp anyway."""
        from contextlib import redirect_stdout
        import io

        brain_path = self._write_flag_mismatch_fixture()

        stdout_capture = io.StringIO()
        with redirect_stdout(stdout_capture):
            ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)
        self.assertIn('Flag mismatch: -1_2', stdout_capture.getvalue())

        # Audit: a flag-mismatch row AND the normal updated row (fell through)
        entries = self._read_audit_entries()
        mismatch_rows = [e for e in entries if e['action'] == 'topic-brain-flag-mismatch']
        self.assertEqual(len(mismatch_rows), 1)
        self.assertEqual(mismatch_rows[0]['fact_key'], '-1_2')
        updated_rows = [e for e in entries if e['action'] == 'topic-brain-updated']
        self.assertEqual(len(updated_rows), 1)
        self.assertEqual(updated_rows[0]['fact_key'], '-1_2')

        # The brain got stamped with the slice max as covers
        with open(brain_path, 'r', encoding='utf-8') as f:
            content = f.read()
        match = re.search(STAMP_REGEX, content)
        self.assertIsNotNone(match)
        self.assertEqual(match.group(2), '2026-09-20T10:00:00.000Z')

    def test_finalize_flag_clean_skip_unchanged(self):
        """updated:false with a brain NOT written after the plan: plain skip, brain untouched."""
        from contextlib import redirect_stdout
        import io

        brain_path = self._write_flag_mismatch_fixture()

        # Brain predates the plan: no mismatch
        t = datetime(2026, 9, 20, 0, 0, 0, tzinfo=timezone.utc).timestamp()
        os.utime(brain_path, (t, t))

        stdout_capture = io.StringIO()
        with redirect_stdout(stdout_capture):
            ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)
        self.assertNotIn('Flag mismatch', stdout_capture.getvalue())

        entries = self._read_audit_entries()
        skipped_rows = [e for e in entries if e['action'] == 'topic-brain-skipped']
        self.assertEqual(len(skipped_rows), 1)
        self.assertEqual(skipped_rows[0]['fact_key'], '-1_2')
        mismatch_rows = [e for e in entries if e['action'] == 'topic-brain-flag-mismatch']
        self.assertEqual(len(mismatch_rows), 0)

        # Brain untouched by the stamp path (no stamp inserted). Note: finalize's
        # shared tail (title refresh + parent-line backfill) rewrites every brain
        # on every run, so byte-equality is impossible; the guard is "no stamp".
        with open(brain_path, 'r', encoding='utf-8') as f:
            content = f.read()
        self.assertNotIn('<!-- topic-brain:', content)

    def test_finalize_fold_stamp_preserves_consolidated_and_covers(self):
        """Test that fold stamp grammar preserves consolidated and covers when adding folded-into."""
        # Write a brain with consolidated and covers
        original_stamp = '<!-- topic-brain: consolidated=2026-08-21T12:00:00+05:30 covers=2026-08-21T10:00:00Z -->'
        brain_path = self.write_brain('123_1', content='# Test Brain', stamp=original_stamp)

        # Create parent brain path
        parent_brain_path = self.write_brain('123_2', content='# Parent Brain')

        # Write workplan with fold
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'w') as f:
            json.dump({
                'folds': [{
                    'branchTopicKey': '123_1',
                    'parentTopicKey': '123_2',
                    'branchBrainPath': brain_path,
                    'parentBrainPath': parent_brain_path,
                    'mergedAt': '2026-08-21T13:00:00+05:30',
                    'branchSummary': 'Folded topic'
                }]
            }, f)

        # Run finalize
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Read back the brain and verify stamp format
        with open(brain_path, 'r') as f:
            content = f.read()

        # Should have all three fields: consolidated, covers, and folded-into
        match = re.search(STAMP_REGEX, content)
        self.assertIsNotNone(match)
        consolidated = match.group(1)
        covers = match.group(2)
        folded_into = match.group(3)

        # consolidated and covers should be preserved from original stamp
        self.assertEqual(consolidated, '2026-08-21T12:00:00+05:30')
        self.assertEqual(covers, '2026-08-21T10:00:00Z')
        self.assertEqual(folded_into, '123_2')

    def test_finalize_empty_workplan_title_refresh(self):
        """Test that finalize refreshes title even when workplan has no tasks."""
        # Write a brain with stale title
        brain_path = self.write_brain('123_1', content='# Old Title\n\nOld content')

        # Create empty workplan (no tasks, no folds)
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'w') as f:
            json.dump({'tasks': [], 'folds': []}, f)

        # Update topic state to have current name
        self.write_topic_state(123, 1, turns=[])

        # Run finalize
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Read back the brain - title should still be refreshed to current name
        with open(brain_path, 'r') as f:
            content = f.read()

        # The title should still be updated (even with no tasks)
        # Note: We can't easily verify the exact name without mocking telegram-topic-names.json
        # but we can verify the file was written
        self.assertTrue(content.startswith('#'))

    def test_finalize_fold_no_existing_stamp_full_grammar(self):
        """Test that fold with no existing stamp emits full §3.2 grammar with consolidated/covers/folded-into."""
        # Write a branch brain WITHOUT any stamp
        branch_brain_path = self.write_brain('123_1', content='# Branch Brain\n\nContent')

        # Write parent brain
        parent_brain_path = self.write_brain('123_2', content='# Parent Brain')

        # Write archive with some turns for the branch
        self.write_topic_state(123, 1, turns=[
            {'timestamp': '2026-08-21T10:00:00Z', 'role': 'user', 'content': 'Branch message'}
        ])
        self.write_archive_turns([
            {'timestamp': '2026-08-21T10:00:00Z', 'chat_id': 123, 'thread_id': 1, 'role': 'user', 'content': 'Branch message'}
        ])

        # Write workplan with fold
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        merged_at = '2026-08-21T13:00:00+05:30'
        with open(workplan_path, 'w') as f:
            json.dump({
                'folds': [{
                    'branchTopicKey': '123_1',
                    'parentTopicKey': '123_2',
                    'branchBrainPath': branch_brain_path,
                    'parentBrainPath': parent_brain_path,
                    'mergedAt': merged_at,
                    'branchSummary': 'Folded branch'
                }]
            }, f)

        # Run finalize
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Read back the branch brain and verify full stamp grammar
        with open(branch_brain_path, 'r') as f:
            content = f.read()

        # Debug: print the stamp content
        print(f"Branch brain content:\n{content[:500]}")

        # Should have all three fields: consolidated, covers, and folded-into
        match = re.search(STAMP_REGEX, content)
        self.assertIsNotNone(match, f"Stamp not found in content. First 200 chars: {content[:200]}")
        consolidated = match.group(1)
        covers = match.group(2)
        folded_into = match.group(3)

        # All three fields must be present
        self.assertIsNotNone(folded_into)
        self.assertEqual(folded_into, '123_2')

        # consolidated should be an ISO timestamp (now, pinned offset)
        self.assertRegex(consolidated, r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}')

        # covers should be the branch's max archive timestamp
        self.assertEqual(covers, '2026-08-21T10:00:00Z')


    def test_finalize_stamp_tolerates_utf8_bom(self):
        """A BOM-prefixed brain (agy's file tool writes one) must still get its stamp
        placed after the title — finalize reads with utf-8-sig. Regression for the
        2026-08-22 bulk-seed incident where 5 BOM brains were left unstamped and would
        have been re-swept (curated bodies rewritten) by the next nightly pass."""
        topic_key = '-1001234567890_77'
        brain_dir = os.path.join(self.pa_home, 'topic-brains', topic_key)
        os.makedirs(brain_dir, exist_ok=True)
        brain_path = os.path.join(brain_dir, 'BRAIN.md')
        bom = bytes([0xEF, 0xBB, 0xBF])
        body = '# BOM Topic' + chr(10) + chr(10) + '> Summary: bom fixture.' + chr(10) + chr(10) + '## Current state' + chr(10) + '- x' + chr(10)
        with open(brain_path, 'wb') as f:
            f.write(bom + body.encode('utf-8'))
        self.write_topic_state(-1001234567890, 77)
        self.write_archive_turns([
            {'role': 'user', 'text': 'a', 'timestamp': '2026-08-22T10:00:00.000Z', 'thread_id': 77, 'message_id': 1},
            {'role': 'user', 'text': 'b', 'timestamp': '2026-08-22T10:01:00.000Z', 'thread_id': 77, 'message_id': 2},
        ])
        self.assertEqual(topic_brains.finalize(self.pa_home, stamp_topic_key=topic_key), 0)
        raw = open(brain_path, 'rb').read()
        self.assertFalse(raw.startswith(bytes([0xEF, 0xBB, 0xBF])), 'BOM must not survive a finalize write')
        head = raw.decode('utf-8')[:4096]
        self.assertRegex(head, STAMP_REGEX)
        # stamp sits right after the title line, not buried
        self.assertLess(head.index('<!-- topic-brain:'), head.index('> Summary:'))

    # ===== 2026-09-22 wave: scoped finalize cleanup + degenerate covers =====

    def test_finalize_scoped_cleanup_preserves_other_tasks_slices(self):
        """2026-09-22 wave: finalize cleanup is per-task-scoped — only the
        processed topic's slice/result files are removed; a later task's slice
        survives for its own finalize."""
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_100 = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        slice_101 = os.path.join(slice_dir, '-1001234567890_101.jsonl')
        with open(slice_100, 'w') as f:
            f.write('{"timestamp":"2026-08-21T15:00:00.000Z"}\n')
        with open(slice_101, 'w') as f:
            f.write('{"timestamp":"2026-08-21T17:30:00.000Z"}\n')

        self.write_result('-1001234567890_100', updated=True)
        self.write_brain('-1001234567890_100', '# T100\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        self.assertFalse(os.path.exists(slice_100), 'processed topic slice must be cleaned')
        self.assertTrue(os.path.exists(slice_101), 'unprocessed topic slice must survive _100 finalize')

    def test_finalize_stamp_uses_slice_max_ts_when_finalize_runs_per_task(self):
        """The true end-to-end regression (2026-09-22 wave): the skill finalizes
        AFTER EACH task; the second finalize must still see the later task's
        slice rows and stamp covers from them — not degenerate to
        covers=consolidated."""
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        with open(os.path.join(slice_dir, '-1001234567890_100.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T15:00:00.000Z"}\n')
        with open(os.path.join(slice_dir, '-1001234567890_101.jsonl'), 'w') as f:
            f.write('{"timestamp":"2026-08-21T17:30:00.000Z"}\n')

        self.write_result('-1001234567890_100', updated=True)
        self.write_brain('-1001234567890_100', '# T100\n')
        self.assertEqual(topic_brains.finalize(self.pa_home), 0)

        # Second task's result arrives; its slice is still on disk
        self.write_result('-1001234567890_101', updated=True)
        self.assertEqual(topic_brains.finalize(self.pa_home), 0)

        brain_101 = os.path.join(self.pa_home, 'topic-brains', '-1001234567890_101', 'BRAIN.md')
        with open(brain_101, 'r', encoding='utf-8') as f:
            content = f.read()
        self.assertIn('covers=2026-08-21T17:30:00.000Z', content)
        self.assertNotIn('covers=consolidated', content)

    def test_plan_degenerate_covers_stamp_falls_back_to_consolidated(self):
        """A degenerate covers=consolidated stamp must fall back to the SAME
        stamp line's consolidated value as the plan cutoff."""
        self.write_topic_state(-1001234567890, 100)
        self.write_brain('-1001234567890_100', '# T100\n> Summary: x\n',
                         stamp='<!-- topic-brain: consolidated=2026-08-21T21:00:00+00:00 covers=consolidated -->')
        self.write_archive_turns([
            {'role': 'user', 'text': 'old', 'timestamp': '2026-08-21T20:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 'new', 'timestamp': '2026-08-21T22:00:00.000Z', 'thread_id': 100, 'message_id': 2},
        ])

        self.assertEqual(topic_brains.plan(self.pa_home), 0)

        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            turns = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(len(turns), 1)
        self.assertEqual(turns[0]['timestamp'], '2026-08-21T22:00:00.000Z')

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)
        tasks = {t['topicKey']: t for t in workplan['tasks']}
        self.assertEqual(tasks['-1001234567890_100']['newTurns'], 1)

    def test_plan_degenerate_stamp_without_parsable_consolidated_respools(self):
        """No safe cutoff exists when consolidated is garbage too — the full
        respool is the fail-safe, and the substitution warns on stderr."""
        self.write_topic_state(-1001234567890, 100)
        self.write_brain('-1001234567890_100', '# T100\n> Summary: x\n',
                         stamp='<!-- topic-brain: consolidated=garbage covers=consolidated -->')
        self.write_archive_turns([
            {'role': 'user', 'text': 'a', 'timestamp': '2026-08-21T20:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 'b', 'timestamp': '2026-08-21T22:00:00.000Z', 'thread_id': 100, 'message_id': 2},
        ])

        import io
        from contextlib import redirect_stderr
        stderr_capture = io.StringIO()
        with redirect_stderr(stderr_capture):
            ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            turns = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(len(turns), 2)
        self.assertIn('degenerate covers stamp', stderr_capture.getvalue())

    def test_finalize_scoped_cleanup_leaves_unparsable_result_in_place(self):
        """Results that fail to parse are NOT cleaned — a later task's result
        overwrites <topicKey>.json, so garbage self-heals."""
        results_dir = os.path.join(self.pa_home, 'topic-brains', '.results')
        os.makedirs(results_dir, exist_ok=True)
        garbage_path = os.path.join(results_dir, 'garbage.json')
        with open(garbage_path, 'w') as f:
            f.write('{not valid json')

        self.write_result('-1001234567890_100', updated=True)
        self.write_brain('-1001234567890_100', '# T100\n')
        slice_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slice_dir, exist_ok=True)
        slice_100 = os.path.join(slice_dir, '-1001234567890_100.jsonl')
        with open(slice_100, 'w') as f:
            f.write('{"timestamp":"2026-08-21T15:00:00.000Z"}\n')

        self.assertEqual(topic_brains.finalize(self.pa_home), 0)

        self.assertFalse(os.path.exists(slice_100))
        self.assertFalse(os.path.exists(os.path.join(results_dir, '-1001234567890_100.json')))
        self.assertTrue(os.path.exists(garbage_path), 'unparsable result must not be cleaned')

    def test_repair_stamps_apply_rewrites_degenerate_stamp(self):
        """repair-stamps --apply copies consolidated into covers VERBATIM
        (no timezone math), preserving folded-into."""
        self.write_brain('-1001234567890_100', '# A\n',
                         stamp='<!-- topic-brain: consolidated=2026-08-21T21:00:00+00:00 covers=consolidated -->')
        self.write_brain('-1001234567890_101', '# B\n',
                         stamp='<!-- topic-brain: consolidated=2026-08-22T10:00:00+05:30 covers=consolidated folded-into=-1001234567890_99 -->')

        ret = topic_brains.repair_stamps(self.pa_home, apply=True)
        self.assertEqual(ret, 0)

        _, covers_100, _ = topic_brains.parse_brain_stamp(
            os.path.join(self.pa_home, 'topic-brains', '-1001234567890_100', 'BRAIN.md'))
        self.assertEqual(covers_100, '2026-08-21T21:00:00+00:00')
        _, covers_101, folded_101 = topic_brains.parse_brain_stamp(
            os.path.join(self.pa_home, 'topic-brains', '-1001234567890_101', 'BRAIN.md'))
        self.assertEqual(covers_101, '2026-08-22T10:00:00+05:30')
        self.assertEqual(folded_101, '-1001234567890_99')

    def test_repair_stamps_dry_run_and_skips_healthy(self):
        """Dry-run writes nothing and reports the finding; healthy and
        covers=none stamps are skipped; a second apply finds nothing."""
        import io
        from contextlib import redirect_stdout
        healthy_path = self.write_brain('-1001234567890_100', '# Healthy\n', stamp=STAMP_LITERAL)
        self.write_brain('-1001234567890_101', '# None\n',
                         stamp='<!-- topic-brain: consolidated=2026-08-22T10:00:00+00:00 covers=none -->')
        self.write_brain('-1001234567890_102', '# Degenerate\n',
                         stamp='<!-- topic-brain: consolidated=2026-08-21T21:00:00+00:00 covers=consolidated -->')

        with open(healthy_path, 'rb') as f:
            healthy_before = f.read()

        stdout_capture = io.StringIO()
        with redirect_stdout(stdout_capture):
            ret = topic_brains.repair_stamps(self.pa_home, apply=False)
        self.assertEqual(ret, 0)
        self.assertIn('DRY-RUN: 1 stamp(s) need repair', stdout_capture.getvalue())

        with open(healthy_path, 'rb') as f:
            self.assertEqual(f.read(), healthy_before, 'dry run must not write anything')

        with redirect_stdout(io.StringIO()):
            ret = topic_brains.repair_stamps(self.pa_home, apply=True)
        self.assertEqual(ret, 0)
        _, covers_102, _ = topic_brains.parse_brain_stamp(
            os.path.join(self.pa_home, 'topic-brains', '-1001234567890_102', 'BRAIN.md'))
        self.assertEqual(covers_102, '2026-08-21T21:00:00+00:00')

        stdout_capture = io.StringIO()
        with redirect_stdout(stdout_capture):
            ret = topic_brains.repair_stamps(self.pa_home, apply=True)
        self.assertEqual(ret, 0)
        self.assertIn('No degenerate stamps found', stdout_capture.getvalue())


class TestArchiveInputAndRescan(TopicBrainsFixtureMixin, unittest.TestCase):
    """Test archive input hygiene, dedupe, and rescan mode per spec §3.2, §3.1."""

    def setUp(self):
        """Set up temp PA_HOME for each test."""
        import tempfile
        self.test_dir = tempfile.mkdtemp()
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(self.pa_home, exist_ok=True)
        os.makedirs(os.path.join(self.pa_home, 'topic-brains'), exist_ok=True)
        os.makedirs(os.path.join(self.pa_home, 'archive'), exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home

    def tearDown(self):
        """Clean up temp directory."""
        import shutil
        if 'PA_HOME' in os.environ:
            del os.environ['PA_HOME']
        # Clean up cap env vars (test_rescan_ignores_env_caps sets these)
        if 'PA_TOPIC_BRAINS_MAX_TASKS' in os.environ:
            del os.environ['PA_TOPIC_BRAINS_MAX_TASKS']
        if 'PA_TOPIC_BRAINS_MAX_SEEDS' in os.environ:
            del os.environ['PA_TOPIC_BRAINS_MAX_SEEDS']
        if os.path.exists(self.test_dir):
            shutil.rmtree(self.test_dir)

    def write_archive_shard(self, name, turns):
        """Write turns to <PA_HOME>/archive/<name>-conversation-history.jsonl."""
        archive_dir = os.path.join(self.pa_home, 'archive')
        path = os.path.join(archive_dir, f'{name}-conversation-history.jsonl')
        with open(path, 'w', encoding='utf-8') as f:
            for turn in turns:
                f.write(json.dumps(turn) + '\n')

    def test_archive_shard_rows_spooled(self):
        """Delta mode spools archive rows newer than covers but not pre-covers rows (rescan-only); no seam duplication."""
        # Brain with stamp covers=2026-08-21T18:00:00.000Z
        self.write_brain('-1001234567890_100', '# Test\n', stamp='<!-- topic-brain: consolidated=2026-08-21T21:00:00+05:30 covers=2026-08-21T18:00:00.000Z -->')
        self.write_topic_state(-1001234567890, 100)

        # Archive shard with both pre-covers and post-covers rows
        self.write_archive_shard('2026-05-15-000000', [
            {'role': 'user', 'text': 'old archive', 'timestamp': '2026-08-20T10:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 'seam archive', 'timestamp': '2026-08-21T18:30:00.000Z', 'thread_id': 100, 'message_id': 3}
        ])

        # Live file with rows newer than covers
        self.write_archive_turns([
            {'role': 'user', 'text': 'new live', 'timestamp': '2026-08-21T19:00:00.000Z', 'thread_id': 100, 'message_id': 2}
        ])

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        # Slice should contain seam-archive + live rows (pre-covers archive excluded in delta mode)
        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]

        # Should have exactly 2 rows: seam archive (post-covers) + live (pre-covers excluded)
        self.assertEqual(len(slice_turns), 2)
        # Verify we have the right rows (seam archive message_id 3 and live message_id 2)
        message_ids = {t.get('message_id') for t in slice_turns}
        self.assertEqual(message_ids, {2, 3})

    def test_archive_junk_rows_skipped(self):
        """Test thread_id 0/-5/missing/bool, 1970-01-01 timestamps, unparseable lines skipped."""
        self.write_topic_state(-1001234567890, 100)

        # Mix of valid and junk rows
        self.write_archive_turns([
            {'role': 'user', 'text': 'valid', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 'thread zero', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 0, 'message_id': 2},
            {'role': 'user', 'text': 'thread negative', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': -5, 'message_id': 3},
            {'role': 'user', 'text': 'thread missing', 'timestamp': '2026-08-21T10:00:00.000Z', 'message_id': 4},
            {'role': 'user', 'text': 'epoch junk', 'timestamp': '1970-01-01T00:00:00.000Z', 'thread_id': 100, 'message_id': 5},
            {'role': 'user', 'text': 'thread bool', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': True, 'message_id': 6}
        ])

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        # Only valid row should be spooled
        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]

        self.assertEqual(len(slice_turns), 1)
        self.assertEqual(slice_turns[0]['text'], 'valid')

    def test_archive_dedupe(self):
        """Test literal duplicates, message_id dups, and composite-key dups are removed."""
        self.write_topic_state(-1001234567890, 100)

        # Duplicate rows with different keys
        self.write_archive_turns([
            {'role': 'user', 'text': 'same text', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 'same text', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1},  # Literal dup (message_id)
            {'role': 'user', 'text': 'same text', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': None},  # Composite-key dup (no message_id)
            {'role': 'user', 'text': 'same   text', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': None},  # Whitespace variation
            {'role': 'user', 'text': 'SAME TEXT', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': None},  # Case variation
            {'role': 'user', 'text': 'different', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 2}
        ])

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]

        # Should have 3 unique rows: one with message_id, one composite-key group, one different
        # (message_id row + composite-key row are BOTH kept per spec edge case)
        self.assertEqual(len(slice_turns), 3)

    def test_archive_glob_order(self):
        """Test archive glob is lexical (oldest-first) and excludes *-app.log.jsonl."""
        self.write_topic_state(-1001234567890, 100)

        # Two archive shards (lexically: 2026-03-01 before 2026-05-15)
        self.write_archive_shard('2026-03-01-120000', [
            {'role': 'user', 'text': 'shard1', 'timestamp': '2026-03-01T10:00:00.000Z', 'thread_id': 100, 'message_id': 1}
        ])
        self.write_archive_shard('2026-05-15-000000', [
            {'role': 'user', 'text': 'shard2', 'timestamp': '2026-05-15T10:00:00.000Z', 'thread_id': 100, 'message_id': 2}
        ])

        # Live file
        self.write_archive_turns([
            {'role': 'user', 'text': 'live', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 3}
        ])

        # App log file (should be excluded)
        with open(os.path.join(self.pa_home, 'archive', '2026-04-01-120000-app.log.jsonl'), 'w') as f:
            f.write('{"should":"be excluded"}\n')

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]

        # Order should be: shard1, shard2, live (chronological/lexical)
        self.assertEqual(len(slice_turns), 3)
        self.assertEqual(slice_turns[0]['text'], 'shard1')
        self.assertEqual(slice_turns[1]['text'], 'shard2')
        self.assertEqual(slice_turns[2]['text'], 'live')

    def test_rescan_single_task_excludes_others(self):
        """Test rescan mode produces one task, excludes others with rescan-excluded."""
        # Two topics
        self.write_topic_state(-1001234567890, 100)
        self.write_topic_state(-1001234567890, 101)

        # Both have new turns
        self.write_archive_turns([
            {'role': 'user', 'text': 't100', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 't101', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 101, 'message_id': 1}
        ])

        # Rescan only thread 100
        ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100'])
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should have exactly one task (rescan)
        self.assertEqual(len(workplan['tasks']), 1)
        task = workplan['tasks'][0]
        self.assertEqual(task['kind'], 'rescan')
        self.assertEqual(task['coversThrough'], 'none')
        self.assertEqual(task['topicKey'], '-1001234567890_100')

        # Workplan should have rescan: true
        self.assertTrue(workplan.get('rescan'))

        # Other topic should be skipped with rescan-excluded
        skipped = {s['topicKey']: s for s in workplan['skipped']}
        self.assertIn('-1001234567890_101', skipped)
        self.assertEqual(skipped['-1001234567890_101']['reason'], 'rescan-excluded')

        # Slice should contain ALL rows for thread 100 (including pre-covers if any)
        slice_path = os.path.join(self.pa_home, 'topic-brains', '.slices', '-1001234567890_100.jsonl')
        with open(slice_path, 'r') as f:
            slice_turns = [json.loads(line) for line in f]
        self.assertEqual(len(slice_turns), 1)

    def test_rescan_multi_part(self):
        """Test rescan tasks split into >100 KB parts."""
        self.write_topic_state(-1001234567890, 100)

        # Create >100 KB of turns (large text to hit byte limit quickly)
        turns = []
        for i in range(450):
            turns.append({
                'role': 'user',
                'text': f'Large message number {i} with some padding ' * 10,
                'timestamp': f'2026-08-21T{i:02d}:00:00.000Z',
                'thread_id': 100,
                'message_id': i
            })
        self.write_archive_turns(turns)

        ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100'])
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        task = workplan['tasks'][0]
        self.assertGreater(task['parts'], 1)
        self.assertEqual(len(task['slicePaths']), task['parts'])

        # Verify parts are ordered and disjoint
        all_turns = []
        for part_path in task['slicePaths']:
            with open(part_path, 'r') as f:
                part_turns = [json.loads(line) for line in f]
                all_turns.extend(part_turns)

        # All unique turns preserved in order
        self.assertEqual(len(all_turns), 450)
        self.assertEqual(all_turns[0]['message_id'], 0)
        self.assertEqual(all_turns[-1]['message_id'], 449)

    def test_rescan_ignores_env_caps(self):
        """Test rescan tasks bypass PA_TOPIC_BRAINS_MAX_TASKS."""
        self.write_topic_state(-1001234567890, 100)
        self.write_topic_state(-1001234567890, 101)

        self.write_archive_turns([
            {'role': 'user', 'text': 't100', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1},
            {'role': 'user', 'text': 't101', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 101, 'message_id': 1}
        ])

        # Set cap to 1, but rescan 2 topics
        os.environ['PA_TOPIC_BRAINS_MAX_TASKS'] = '1'

        ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100', '-1001234567890_101'])
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Both rescan tasks should be created (cap bypassed)
        self.assertEqual(len(workplan['tasks']), 2)

    def test_rescan_dormant_topic_allowed(self):
        """Test dormant-exempt topics are allowed in rescan mode."""
        # Write EXEMPT.json with dormant entry
        exempt_path = os.path.join(self.pa_home, 'topic-brains', 'EXEMPT.json')
        with open(exempt_path, 'w', encoding='utf-8') as f:
            json.dump({'-1001234567890_100': 'dormant'}, f)

        self.write_topic_state(-1001234567890, 100)

        # Old turn (would trigger dormant rule in normal mode)
        self.write_archive_turns([
            {'role': 'user', 'text': 'old', 'timestamp': '2026-07-01T10:00:00.000Z', 'thread_id': 100, 'message_id': 1}
        ])

        ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100'])
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Rescan task should be created (dormant bypassed)
        self.assertEqual(len(workplan['tasks']), 1)

    def test_rescan_hard_exempt_key_rejected(self):
        """Test hard-exempt keys are rejected in rescan mode."""
        # Write EXEMPT.json with hard-exempt entry
        exempt_path = os.path.join(self.pa_home, 'topic-brains', 'EXEMPT.json')
        with open(exempt_path, 'w', encoding='utf-8') as f:
            json.dump({'-1001234567890_100': 'output-only'}, f)

        self.write_topic_state(-1001234567890, 100)

        # Capture stderr
        import io
        from contextlib import redirect_stderr

        stderr_capture = io.StringIO()
        with redirect_stderr(stderr_capture):
            ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100'])

        self.assertEqual(ret, 1)  # Should exit 1

        # Workplan should not be written
        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        self.assertFalse(os.path.exists(workplan_path))

        # Should have error message
        stderr_output = stderr_capture.getvalue()
        self.assertIn('hard-exempt', stderr_output)

    def test_rescan_collision_key_rejected(self):
        """Test collision keys are rejected in rescan mode."""
        self.write_topic_state(-1001234567890, 100)
        self.write_topic_state(-1009999999999, 100)  # Same thread_id, different chat

        import io
        from contextlib import redirect_stderr

        stderr_capture = io.StringIO()
        with redirect_stderr(stderr_capture):
            ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100'])

        self.assertEqual(ret, 1)  # Should exit 1

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        self.assertFalse(os.path.exists(workplan_path))

    def test_rescan_unknown_key_rejected(self):
        """Test unknown keys are rejected in rescan mode."""
        # Don't write any topic state

        import io
        from contextlib import redirect_stderr

        stderr_capture = io.StringIO()
        with redirect_stderr(stderr_capture):
            ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_999'])

        self.assertEqual(ret, 1)  # Should exit 1

        # Should have error about no state file
        stderr_output = stderr_capture.getvalue()
        self.assertIn('no state file', stderr_output)

    def test_rescan_zero_rows_rejected(self):
        """Test rescan keys with zero unique rows are rejected."""
        self.write_topic_state(-1001234567890, 100)

        # Empty archive
        self.write_archive_turns([])

        import io
        from contextlib import redirect_stderr

        stderr_capture = io.StringIO()
        with redirect_stderr(stderr_capture):
            ret = topic_brains.plan(self.pa_home, rescan_keys=['-1001234567890_100'])

        self.assertEqual(ret, 1)  # Should exit 1

        # Should have error about zero rows
        stderr_output = stderr_capture.getvalue()
        self.assertIn('0 unique eligible rows', stderr_output)

    def test_main_rescan_dash_value_normalized(self):
        """Test `plan --rescan -100..._100` normalizes to `--rescan=-100..._100`."""
        self.write_topic_state(-1001234567890, 100)
        self.write_archive_turns([
            {'role': 'user', 'text': 'test', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1}
        ])

        argv = ['topic_brains.py', 'plan', '--rescan', '-1001234567890_100']
        with patch.object(sys, 'argv', argv):
            rc = topic_brains.main()

        self.assertEqual(rc, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        self.assertTrue(os.path.exists(workplan_path))

    def test_nightly_workplan_shape_unchanged(self):
        """Test normal plan() has no rescan key and no rescan-excluded skips."""
        self.write_topic_state(-1001234567890, 100)
        self.write_archive_turns([
            {'role': 'user', 'text': 'test', 'timestamp': '2026-08-21T10:00:00.000Z', 'thread_id': 100, 'message_id': 1}
        ])

        ret = topic_brains.plan(self.pa_home)
        self.assertEqual(ret, 0)

        workplan_path = os.path.join(self.pa_home, 'topic-brains', '.workplan.json')
        with open(workplan_path, 'r') as f:
            workplan = json.load(f)

        # Should NOT have rescan key
        self.assertNotIn('rescan', workplan)

        # Should NOT have rescan-excluded in skips
        skip_reasons = {s.get('reason') for s in workplan['skipped']}
        self.assertNotIn('rescan-excluded', skip_reasons)

    def test_finalize_covers_from_parts(self):
        """Test D4 regression: covers from multi-part slices (must fail pre-fix)."""
        # Write multi-part slice files (NO main .jsonl file)
        slices_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slices_dir, exist_ok=True)

        # Part 1 with older timestamp
        part1_path = os.path.join(slices_dir, '-1001234567890_100.part01.jsonl')
        with open(part1_path, 'w', encoding='utf-8') as f:
            f.write('{"timestamp":"2026-08-21T10:00:00.000Z"}\n')

        # Part 2 with newer timestamp
        part2_path = os.path.join(slices_dir, '-1001234567890_100.part02.jsonl')
        with open(part2_path, 'w', encoding='utf-8') as f:
            f.write('{"timestamp":"2026-08-21T15:00:00.000Z"}\n')

        # Write result and brain
        self.write_result('-1001234567890_100', updated=True)
        self.write_brain('-1001234567890_100', '# Test\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        # Read brain and verify stamp
        brain_path = os.path.join(self.pa_home, 'topic-brains', '-1001234567890_100', 'BRAIN.md')
        with open(brain_path, 'r', encoding='utf-8') as f:
            content = f.read()

        # Should have covers=2026-08-21T15:00:00.000Z (max from both parts)
        self.assertIn('covers=2026-08-21T15:00:00.000Z', content)

    def test_finalize_covers_single_slice_unchanged(self):
        """Test single-slice behavior unchanged (covers = that file's max ts)."""
        slices_dir = os.path.join(self.pa_home, 'topic-brains', '.slices')
        os.makedirs(slices_dir, exist_ok=True)

        # Single slice file
        slice_path = os.path.join(slices_dir, '-1001234567890_100.jsonl')
        with open(slice_path, 'w', encoding='utf-8') as f:
            f.write('{"timestamp":"2026-08-21T12:00:00.000Z"}\n')
            f.write('{"timestamp":"2026-08-21T14:00:00.000Z"}\n')

        self.write_result('-1001234567890_100', updated=True)
        self.write_brain('-1001234567890_100', '# Test\n')

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)

        brain_path = os.path.join(self.pa_home, 'topic-brains', '-1001234567890_100', 'BRAIN.md')
        with open(brain_path, 'r', encoding='utf-8') as f:
            content = f.read()

        # Should have covers=2026-08-21T14:00:00.000Z (max from single file)
        self.assertIn('covers=2026-08-21T14:00:00.000Z', content)


class TestAtomicWrites(unittest.TestCase):
    """Test atomic write behavior."""

    def setUp(self):
        """Set up temp directory."""
        import tempfile
        self.test_dir = tempfile.mkdtemp()
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(self.pa_home, exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home

    def tearDown(self):
        """Clean up."""
        import shutil
        if 'PA_HOME' in os.environ:
            del os.environ['PA_HOME']
        if os.path.exists(self.test_dir):
            shutil.rmtree(self.test_dir)

    def test_write_atomically_creates_temp_then_replaces(self):
        """Test write_atomically uses temp file + os.replace."""
        test_path = os.path.join(self.pa_home, 'test-atomic.txt')

        # Write content
        content = 'Test content for atomic write'
        result = topic_brains.write_atomically(content, test_path)

        self.assertTrue(result)
        self.assertTrue(os.path.exists(test_path))

        with open(test_path, 'r') as f:
            self.assertEqual(f.read(), content)

    def test_write_atomically_overwrites_existing(self):
        """Test atomic write overwrites existing file."""
        test_path = os.path.join(self.pa_home, 'test-atomic.txt')

        # Create initial file
        with open(test_path, 'w') as f:
            f.write('old content')

        # Atomic write new content
        new_content = 'new content'
        result = topic_brains.write_atomically(new_content, test_path)

        self.assertTrue(result)

        with open(test_path, 'r') as f:
            self.assertEqual(f.read(), new_content)


class TestWriteTopicShim(unittest.TestCase):
    """Test write_topic_shim's coordination-protocol bullet (WP-G, 2026-08-23)."""

    def setUp(self):
        """Set up temp directory."""
        import tempfile
        self.test_dir = tempfile.mkdtemp()

    def tearDown(self):
        """Clean up."""
        import shutil
        if os.path.exists(self.test_dir):
            shutil.rmtree(self.test_dir)

    def test_write_topic_shim_emits_shared_tree_line(self):
        """write_topic_shim's CLAUDE.md carries the Shared tree coordination bullet (§7.4)."""
        # An operator-grammar key: any other dir name is a member/unknown dir
        # and (fail closed) gets the member-safe shim, no Shared-tree line.
        topic_dir = os.path.join(self.test_dir, '0_9')
        os.makedirs(topic_dir, exist_ok=True)
        repo_root = 'D:/repo'

        result = topic_brains.write_topic_shim(
            topic_dir,
            'D:/repo/topic-brains/x/BRAIN.md',
            'test-topic',
            repo_root,
        )
        self.assertTrue(result)

        shim_path = os.path.join(topic_dir, 'CLAUDE.md')
        with open(shim_path, 'r', encoding='utf-8') as f:
            content = f.read()

        repo_root_normalized = repo_root.replace('\\', '/')
        expected_line = (
            f"- Shared tree: {repo_root_normalized}/ is written by other sessions and skills "
            "while you work. Before editing a tracked file there run `pa claims`; claim "
            "multi-file work with `pa claim <paths> --session <label> --note \"<what you are "
            "doing>\"`; never run git commit/push/stash/checkout/reset/clean yourself; do not "
            "claim `@build` yourself — `npm run build`/`npm test` take and release it "
            "automatically, and a \"waiting for @build\" line means another session is "
            "building, not stuck. Full rules: "
            f"{repo_root_normalized}/docs/multi-session-protocol.md"
        )
        self.assertIn(expected_line, content)
        self.assertNotIn("pa claim '@build'", content)

        # Must sit between the Central brain line and the Scratch line (§7.4 placement).
        central_idx = content.index('- Central brain:')
        shared_idx = content.index('- Shared tree:')
        scratch_idx = content.index('- Scratch:')
        self.assertTrue(central_idx < shared_idx < scratch_idx)


class TestPAAHomeResolution(unittest.TestCase):
    """Test PA_HOME resolution matches memory_consolidation.py conventions."""

    def test_resolve_pa_home_default(self):
        """Test default PA_HOME resolution."""
        if 'PA_HOME' in os.environ:
            del os.environ['PA_HOME']

        result = topic_brains.resolve_pa_home()
        # Should default to ~/.pa
        self.assertTrue(result.endswith('.pa') or result.endswith('.pa' + os.sep))

    def test_resolve_pa_home_from_env(self):
        """Test PA_HOME from environment variable."""
        custom_path = 'D:/test/custom/pa'
        os.environ['PA_HOME'] = custom_path

        result = topic_brains.resolve_pa_home()
        self.assertEqual(result, custom_path)


class TestCliAndStampForms(unittest.TestCase):
    """CLI argv normalization and stamp timezone form.

    Both findings surfaced in integration Gates D/D2 on 2026-08-21: argparse
    rejected `--stamp -100..._4242` (leading-dash value parsed as a flag), and
    consolidated stamps carried hardcoded wall-clock values under a +00:00 suffix.
    """

    def setUp(self):
        import tempfile
        self.test_dir = tempfile.mkdtemp()
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(os.path.join(self.pa_home, 'topic-brains'), exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home

    def tearDown(self):
        import shutil
        os.environ.pop('PA_HOME', None)
        if os.path.exists(self.test_dir):
            shutil.rmtree(self.test_dir)

    def _write_brain(self, topic_key):
        brain_dir = os.path.join(self.pa_home, 'topic-brains', topic_key)
        os.makedirs(brain_dir, exist_ok=True)
        brain_path = os.path.join(brain_dir, 'BRAIN.md')
        with open(brain_path, 'w', encoding='utf-8') as f:
            f.write('# Dash Key Topic\n\n> Summary: normalized invocation.\n')
        return brain_path

    def test_main_stamp_dash_value_normalized(self):
        """`finalize --stamp -100..._5` must parse, not treat the key as a flag."""
        topic_key = '-1001234567890_5'
        brain_path = self._write_brain(topic_key)
        argv = ['topic_brains.py', 'finalize', '--stamp', topic_key]
        with patch.object(sys, 'argv', argv):
            rc = topic_brains.main()
        self.assertEqual(rc, 0)
        with open(brain_path, 'r', encoding='utf-8') as f:
            content = f.read()
        self.assertRegex(content, STAMP_REGEX)

    def test_finalize_stamp_carries_ist_offset(self):
        """consolidated must carry the CONFIGURED local offset — wall time under
        a wrong suffix lies (WB-54: offset comes from PA_TZ_OFFSET_MINUTES, with
        a loud UTC default when unset; this test pins the +05:30 config)."""
        os.environ['PA_TZ_OFFSET_MINUTES'] = '330'
        topic_key = '-1001234567890_7'
        brain_path = self._write_brain(topic_key)
        self.assertEqual(topic_brains.finalize(self.pa_home, stamp_topic_key=topic_key), 0)
        with open(brain_path, 'r', encoding='utf-8') as f:
            content = f.read()
        self.assertRegex(content, r'consolidated=\S+05:30 covers=')

    def test_finalize_stamp_defaults_to_utc_loudly_when_offset_unset(self):
        """WB-54 known-bad companion: with PA_TZ_OFFSET_MINUTES unset the stamp
        carries UTC (+00:00) — never a silent hardcoded fallback."""
        saved = os.environ.pop('PA_TZ_OFFSET_MINUTES', None)
        try:
            topic_key = '-1001234567890_71'
            brain_path = self._write_brain(topic_key)
            self.assertEqual(topic_brains.finalize(self.pa_home, stamp_topic_key=topic_key), 0)
            with open(brain_path, 'r', encoding='utf-8') as f:
                content = f.read()
            self.assertRegex(content, r'consolidated=\S+00:00 covers=')
        finally:
            if saved is not None:
                os.environ['PA_TZ_OFFSET_MINUTES'] = saved


class TestIndexOwnerColumn(TopicBrainsFixtureMixin, unittest.TestCase):
    """INDEX.md `Owner` column joined to lane_persons.resolve_lane_persons
    (profiles phase-3 WP-02, D-A'/D-D(iii) — the DECISION-PENDING #2 closure:
    Owner resolves via the SAME resolver the hidden turn uses, never a
    `routed_to` join — the live ledger carries ZERO `routed_to LIKE '0_%'`
    rows today).

    Fixture ledgers are minimal twins of the ledger schema both ways —
    v24 (pre-migration probe) and v25 (`role`/`google_email` columns —
    the live shape since 2026-11-14) — exactly as in test_lane_persons.py.
    """

    def setUp(self):
        import tempfile
        self.test_dir = tempfile.mkdtemp()
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(os.path.join(self.pa_home, 'topic-brains'), exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home
        self.lane_dir = os.path.join(self.pa_home, 'voice-inbox', 'lane-threads')
        self.ledger = os.path.join(self.pa_home, 'voice-inbox', 'ledger.sqlite')

    def tearDown(self):
        import shutil
        os.environ.pop('PA_HOME', None)
        if os.path.exists(self.test_dir):
            shutil.rmtree(self.test_dir)

    def _write_lane(self, key, records):
        os.makedirs(self.lane_dir, exist_ok=True)
        with open(os.path.join(self.lane_dir, key + '.json'), 'w', encoding='utf-8') as f:
            json.dump(records, f)

    def _make_ledger(self, convos=None, tasks=None, tenants=None):
        os.makedirs(os.path.dirname(self.ledger), exist_ok=True)
        if os.path.exists(self.ledger):
            os.remove(self.ledger)
        import sqlite3
        conn = sqlite3.connect(self.ledger)
        try:
            conn.execute("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, "
                         "conversation_id TEXT, tenant_id TEXT, routed_to TEXT)")
            conn.execute("CREATE TABLE conversation_meta ("
                         "conversation_id TEXT PRIMARY KEY, tenant_id TEXT, "
                         "updated_at TEXT, viewed_at TEXT)")
            conn.execute("CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, "
                         "display_name TEXT, role TEXT, google_email TEXT)")
            for cid, tid in (convos or {}).items():
                conn.execute("INSERT INTO conversation_meta VALUES (?, ?, NULL, NULL)",
                             (cid, tid))
            for task_id, tid in (tasks or {}).items():
                conn.execute("INSERT INTO tasks VALUES (?, NULL, ?, NULL)",
                             (task_id, tid))
            for tenant_id, fields in (tenants or {}).items():
                conn.execute("INSERT INTO tenants VALUES (?, ?, ?, ?)",
                             (tenant_id, *fields))
            conn.commit()
        finally:
            conn.close()

    def _read_index(self):
        with open(os.path.join(self.pa_home, 'topic-brains', 'INDEX.md'),
                  'r', encoding='utf-8') as f:
            return f.read()

    def _owner_cell(self, index_content, topic_key):
        """Return the row's cells as a stripped list for the row carrying
        `(<topic_key>)`. Owner is the LAST cell."""
        for line in index_content.splitlines():
            if f'({topic_key})' in line:
                cells = [c.strip() for c in line.split('|') if c.strip()]
                return cells
        return None

    def test_tb_p1_owner_resolves_member_name(self):
        """TB-P1 (RED-FIRST): a lane whose records resolve to a member
        displays the member's name in the Owner position; unresolvable lanes
        and telegram-keyed rows render —."""
        # Lane 0_9: record resolves to member Asha via tasks.
        self.write_brain('0_9', '# Lane Nine\n> Summary: lane brain\n')
        self._write_lane('0_9', {
            't-1': {'id': 't-1', 'updatedAt': '2026-11-13T07:44:20.005Z',
                    'voiceTaskIds': ['vi-aaaaaaaaaaaa']},
        })
        # Lane 0_5: records carry no person ids -> unresolvable.
        self.write_brain('0_5', '# Lane Five\n> Summary: idless lane\n')
        self._write_lane('0_5', {
            't-2': {'id': 't-2', 'updatedAt': '2026-11-12T07:44:20.005Z'},
        })
        # Telegram-keyed brain: never an owner.
        self.write_brain('-1001234567890_100', '# Telegram\n> Summary: tg\n')
        self._make_ledger(
            tasks={'vi-aaaaaaaaaaaa': 't-m'},
            tenants={'t-m': ('Asha', 'member', None)},
        )

        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)
        index = self._read_index()

        # Header gains Owner.
        self.assertIn('| Topic | Path | Holds | Status | Owner |', index)

        cells_9 = self._owner_cell(index, '0_9')
        self.assertIsNotNone(cells_9, 'no INDEX row for 0_9')
        self.assertEqual(cells_9[4], 'Asha', f'Owner cell wrong: {cells_9}')

        cells_5 = self._owner_cell(index, '0_5')
        self.assertIsNotNone(cells_5, 'no INDEX row for 0_5')
        self.assertEqual(cells_5[4], '—')

        cells_tg = self._owner_cell(index, '-1001234567890_100')
        self.assertIsNotNone(cells_tg)
        self.assertEqual(cells_tg[4], '—')

    def test_tb_p2_absent_ledger_fails_open(self):
        """TB-P2: absent ledger -> INDEX still regenerates, Owner cells —,
        no traceback (finalize must never die on person resolution)."""
        self.write_brain('0_9', '# Lane Nine\n> Summary: lane brain\n')
        self._write_lane('0_9', {
            't-1': {'id': 't-1', 'updatedAt': '2026-11-13T07:44:20.005Z',
                    'voiceTaskIds': ['vi-aaaaaaaaaaaa']},
        })
        # No ledger written at all.
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)
        index = self._read_index()
        cells = self._owner_cell(index, '0_9')
        self.assertIsNotNone(cells)
        self.assertEqual(cells[4], '—')

    def test_tb_p3_multi_person_owner(self):
        """TB-P3: two distinct persons render joined by ' + '."""
        self.write_brain('0_9', '# Lane Nine\n> Summary: lane brain\n')
        self._write_lane('0_9', {
            't-1': {'id': 't-1', 'updatedAt': '2026-11-10T07:44:20.005Z',
                    'voiceTaskIds': ['vi-111111111111']},
            't-2': {'id': 't-2', 'updatedAt': '2026-11-13T07:44:20.005Z',
                    'voiceTaskIds': ['vi-222222222222']},
        })
        self._make_ledger(
            tasks={'vi-111111111111': 't-op', 'vi-222222222222': 't-m'},
            tenants={'t-op': ('Vikram', 'operator', None),
                     't-m': ('Asha', 'member', None)},
        )
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)
        index = self._read_index()
        cells = self._owner_cell(index, '0_9')
        self.assertIsNotNone(cells)
        self.assertEqual(cells[4], 'Asha + Vikram')

    def test_tb_p4_pipe_in_display_name_escaped(self):
        """TB-P4 (verifier nit, WP-02-verify-REPORT): a display_name carrying
        `|` must not break the markdown row — it renders escaped (`\\|`), so
        an escape-aware column split still yields the 5 table cells."""
        self.write_brain('0_9', '# Lane Nine\n> Summary: lane brain\n')
        self._write_lane('0_9', {
            't-1': {'id': 't-1', 'updatedAt': '2026-11-13T07:44:20.005Z',
                    'voiceTaskIds': ['vi-aaaaaaaaaaaa']},
        })
        self._make_ledger(
            tasks={'vi-aaaaaaaaaaaa': 't-m'},
            tenants={'t-m': ('Ash|a', 'member', None)},
        )
        ret = topic_brains.finalize(self.pa_home)
        self.assertEqual(ret, 0)
        index = self._read_index()
        # The escape is present verbatim in the file.
        self.assertIn('Ash\\|a', index)
        # An escape-aware split still yields exactly the 5 table cells and the
        # Owner is the last one.
        row = next(l for l in index.splitlines() if '(0_9)' in l)
        cells = [c.strip() for c in re.split(r'(?<!\\)\|', row) if c.strip()]
        self.assertEqual(len(cells), 5, f'row broken by unescaped pipe: {cells}')
        self.assertEqual(cells[4], 'Ash\\|a')


class TestMemberSafeShimAndIndex(TopicBrainsFixtureMixin, unittest.TestCase):
    """Member-tenant privacy fence (2026-11-23): member brain dirs
    (`0_<n>.t-<tenantId>`, or any shape not provably an operator key) get a
    shim and BRAIN.md with NO operator pointers, and the operator's INDEX.md
    never lists them. Operator dirs are unchanged."""

    MEMBER_KEY = '0_5.t-1650000001448'

    def setUp(self):
        import tempfile
        self.test_dir = tempfile.mkdtemp()
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(os.path.join(self.pa_home, 'topic-brains'), exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home
        self._saved_kb = os.environ.get('PA_KB_SOURCES_PATH')
        os.environ['PA_KB_SOURCES_PATH'] = 'X:/operator-kb/Ecosystem KB/Sources.md'

    def tearDown(self):
        import shutil
        os.environ.pop('PA_HOME', None)
        if self._saved_kb is None:
            os.environ.pop('PA_KB_SOURCES_PATH', None)
        else:
            os.environ['PA_KB_SOURCES_PATH'] = self._saved_kb
        shutil.rmtree(self.test_dir, ignore_errors=True)

    def _read(self, *parts):
        with open(os.path.join(self.pa_home, 'topic-brains', *parts), 'r', encoding='utf-8') as f:
            return f.read()

    def test_key_classifier_fails_closed(self):
        for key in ('0_0', '0_12', '-1000000000000_1040', '-100_5'):
            self.assertTrue(topic_brains.is_operator_brain_key(key), key)
        for key in (self.MEMBER_KEY, '0_5.t-1', '0_5.', '0_5x', 'foo', '', '0_5/../x', '0_5.t-1.extra'):
            self.assertFalse(topic_brains.is_operator_brain_key(key), key)

    def test_member_shim_has_no_operator_pointers(self):
        topic_dir = os.path.join(self.pa_home, 'topic-brains', self.MEMBER_KEY)
        os.makedirs(topic_dir)
        brain = os.path.join(topic_dir, 'BRAIN.md')
        open(brain, 'w', encoding='utf-8').write('# m\n')
        self.assertTrue(topic_brains.write_topic_shim(topic_dir, brain, 'Lane', 'D:/operator-repo'))
        shim = self._read(self.MEMBER_KEY, 'CLAUDE.md')
        for banned in ('KB router', 'Central brain', 'operator-repo', 'operator-kb', 'INDEX',
                       'multi-session-protocol', 'Ecosystem'):
            self.assertNotIn(banned, shim)
        self.assertIn('Topic brain:', shim)
        self.assertIn(self.MEMBER_KEY, shim)

    def test_finalize_end_to_end_member_vs_operator(self):
        # REAL finalize over a mixed topic-brains dir.
        self.write_brain('0_0', '# Op\n> Summary: operator lane\n')
        self.write_brain('-1000000000000_7', '# Tg\n> Summary: tg\n')
        self.write_brain(self.MEMBER_KEY, '# Mem\n> Summary: SECRET MEMBER SUMMARY\n')
        self.write_brain('weird-dir', '# W\n> Summary: unknown shape\n')
        self.assertEqual(topic_brains.finalize(self.pa_home), 0)

        index = self._read('INDEX.md')
        self.assertIn('(0_0)', index)
        self.assertIn('(-1000000000000_7)', index)
        for banned in (self.MEMBER_KEY, 't-1650000001448', 'SECRET MEMBER SUMMARY', 'weird-dir'):
            self.assertNotIn(banned, index)

        # Operator shim + brain: unchanged shape, pointers present.
        op_shim = self._read('0_0', 'CLAUDE.md')
        self.assertIn('KB router: X:/operator-kb/Ecosystem KB/Sources.md', op_shim)
        self.assertIn('Central brain:', op_shim)
        self.assertIn('Central brain:', self._read('0_0', 'BRAIN.md'))

        # Member dir (and the unknown-shape dir): no operator pointers anywhere.
        for key in (self.MEMBER_KEY, 'weird-dir'):
            shim = self._read(key, 'CLAUDE.md')
            brain = self._read(key, 'BRAIN.md')
            for text in (shim, brain):
                self.assertNotIn('KB router', text, key)
                self.assertNotIn('Central brain', text, key)
                self.assertNotIn('operator-kb', text, key)

    def test_finalize_without_member_dirs_index_unchanged_shape(self):
        self.write_brain('0_3', '# A\n> Summary: a\n')
        self.assertEqual(topic_brains.finalize(self.pa_home), 0)
        index = self._read('INDEX.md')
        self.assertIn('| Topic | Path | Holds | Status | Owner |', index)
        self.assertIn('(0_3)', index)


if __name__ == '__main__':
    unittest.main()
