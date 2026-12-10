"""Unit tests for rate_limit_digest — the exactly-once rate-limit parser digest.

Run: python -m unittest discover -s projects/pa-maintenance/tests

Covers the two verified defects it replaces: LLM "last 65 minutes" arithmetic
that triple-reported one event, and 106 gemini spawns for a single input line.
"""
import json
import sys
import tempfile
import unittest
from unittest import mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import rate_limit_digest as rld  # noqa: E402

NOW = datetime(2026, 7, 21, 12, 0, tzinfo=timezone.utc)

ZAI_429 = ("API Error: Request rejected (429) · [1113][Insufficient balance or no "
           "resource package. Please recha")


def entry(ts, worker="zclaude", raw=ZAI_429, reason="no-session-evidence"):
    return json.dumps({"timestamp": ts, "worker": worker, "raw": raw,
                       "session_id": "s", "reason": reason})


class TestSelectNewLines(unittest.TestCase):
    def test_only_unreported_lines_are_returned(self):
        lines = ["a", "b", "c"]
        new, eff, rotated = rld.select_new_lines(lines, 2)
        self.assertEqual(new, ["c"])
        self.assertEqual(eff, 2)
        self.assertFalse(rotated)

    def test_nothing_new_when_cursor_is_current(self):
        new, _eff, rotated = rld.select_new_lines(["a", "b"], 2)
        self.assertEqual(new, [])
        self.assertFalse(rotated)

    def test_truncation_replays_everything(self):
        new, eff, rotated = rld.select_new_lines(["a"], 5)
        self.assertEqual(new, ["a"])
        self.assertEqual(eff, 0)
        self.assertTrue(rotated)


class TestParseAndReplayInput(unittest.TestCase):
    def test_malformed_lines_are_counted_not_fatal(self):
        entries, malformed = rld.parse_entries(["{bad", entry(NOW.isoformat()), "[]"])
        self.assertEqual(len(entries), 1)
        self.assertEqual(malformed, 2)

    def test_missing_worker_becomes_unknown(self):
        self.assertEqual(rld.replay_input({"raw": "x"}),
                         {"timestamp": "", "worker": "unknown", "raw": "x",
                          "session_id": None, "reason": ""})


class TestWithinWindow(unittest.TestCase):
    def test_recent_entry_kept(self):
        e, _ = rld.parse_entries([entry((NOW - timedelta(hours=2)).isoformat())])
        self.assertEqual(len(rld.within_window(e, NOW, 24)), 1)

    def test_old_entry_dropped(self):
        e, _ = rld.parse_entries([entry((NOW - timedelta(days=40)).isoformat())])
        self.assertEqual(rld.within_window(e, NOW, 24), [])

    def test_unparseable_timestamp_counts_as_historical(self):
        e, _ = rld.parse_entries([entry("not-a-date")])
        self.assertEqual(rld.within_window(e, NOW, 24), [])


class TestEndToEnd(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.log = Path(self.tmp.name) / "rate-limit-unparseable.jsonl"
        self.cursor = Path(self.tmp.name) / "cursor.json"
        self.seen = []

        def stub(entries):
            self.seen.append(list(entries))
            return [{"index": i, "verdict": "handled"} for i in range(len(entries))]

        self._patch = mock.patch.object(rld, "replay_entries", stub)
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        self.tmp.cleanup()

    def _run(self, now=NOW, extra=()):
        from io import StringIO
        buf, real = StringIO(), sys.stdout
        sys.stdout = buf
        try:
            code = rld.main(["--file", str(self.log), "--cursor", str(self.cursor),
                             "--now", now.isoformat(), *extra])
        finally:
            sys.stdout = real
        return code, buf.getvalue().strip()

    def test_missing_file_is_no_output(self):
        code, out = self._run()
        self.assertEqual(code, 0)
        self.assertEqual(out, "NO_OUTPUT")

    def test_first_run_ignores_history_but_advances_cursor(self):
        self.log.write_text("\n".join([
            entry("2026-05-12T10:49:16Z"),
            entry("2026-06-15T17:26:07Z"),
        ]) + "\n", encoding="utf-8")
        code, out = self._run()
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 2)

    def test_same_event_is_consumed_exactly_once(self):
        """The regression: a daily job must not re-process a standing entry."""
        self.log.write_text(entry("2026-05-12T10:49:16Z") + "\n", encoding="utf-8")
        self._run()  # first run: adopt, consume nothing
        with self.log.open("a", encoding="utf-8") as fh:
            fh.write(entry("2026-07-21T11:30:00Z") + "\n")
        _code, second = self._run()
        self.assertEqual(second, "NO_OUTPUT")
        self.assertEqual(len(self.seen[-1]), 1)
        calls = len(self.seen)
        for _ in range(3):  # three more runs, no new input
            _code, later = self._run()
            self.assertEqual(later, "NO_OUTPUT")
        self.assertEqual(len(self.seen), calls)

    def test_no_advance_leaves_cursor_untouched(self):
        self.log.write_text(entry("2026-07-21T11:30:00Z") + "\n", encoding="utf-8")
        self._run()  # establish cursor
        before = self.cursor.read_text()
        with self.log.open("a", encoding="utf-8") as fh:
            fh.write(entry("2026-07-21T11:45:00Z") + "\n")
        _code, out = self._run(extra=("--no-advance",))
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(self.cursor.read_text(), before)
        self.assertEqual(len(self.seen[-1]), 1)

    def test_corrupt_cursor_is_adopted_not_crashed_on(self):
        """A hand-edited / half-written state file must not kill the hourly skill.

        `int(cursor["processedLines"])` raised ValueError on a string and
        TypeError on null, and a negative value replayed the tail of the log.
        All three now degrade to first-run semantics: window-guarded (so months
        of history are not dumped into Telegram either), silent, cursor
        re-established.
        """
        self.log.write_text("\n".join([
            entry("2026-05-12T10:49:16Z"),   # both historical — outside the
            entry("2026-06-15T17:26:07Z"),   # 24h adoption window
        ]) + "\n", encoding="utf-8")
        for corrupt in ('{"processedLines": "abc"}', '{"processedLines": null}',
                        '{"processedLines": -5}', '{"processedLines": 1.5}',
                        '{}', '[]', 'not json at all'):
            self.cursor.write_text(corrupt, encoding="utf-8")
            code, out = self._run()
            self.assertEqual(code, 0, corrupt)
            self.assertEqual(out, "NO_OUTPUT", corrupt)
            self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 2,
                             corrupt)

    def test_load_cursor_rejects_unusable_shapes(self):
        for corrupt in ('{"processedLines": "3"}', '{"processedLines": null}',
                        '{"processedLines": -1}', '{"processedLines": true}',
                        '{"updatedAt": "x"}', '[]', '{'):
            self.cursor.write_text(corrupt, encoding="utf-8")
            self.assertIsNone(rld.load_cursor(self.cursor), corrupt)

    def test_load_cursor_accepts_a_well_formed_file(self):
        self.cursor.write_text('{"processedLines": 7, "updatedAt": "x"}', encoding="utf-8")
        self.assertEqual(rld.load_cursor(self.cursor)["processedLines"], 7)

    def test_truncated_log_replays_rather_than_going_silent(self):
        self.log.write_text("\n".join([entry("2026-07-21T11:00:00Z"),
                                       entry("2026-07-21T11:10:00Z")]) + "\n",
                            encoding="utf-8")
        self._run()
        self.log.write_text(entry("2026-07-21T11:50:00Z") + "\n", encoding="utf-8")
        _code, out = self._run()
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(len(self.seen[-1]), 1)
        self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 1)


class TestSignature(unittest.TestCase):
    ROW_24_RAW = ("API Error: Request rejected (429) \u00b7 [1310][Weekly/Monthly Limit Exhausted. "
                  "Your limit will reset at ")

    def test_signature_ignores_ids_and_timestamps(self):
        base = rld.signature_for("zclaude", "no-session-evidence", self.ROW_24_RAW)
        self.assertEqual(base, "ef7bf244fc30")
        other = ("API Error: Request rejected (429) \u00b7 [1310][Weekly/Monthly Limit Exhausted. "
                 "Your limit will reset at 2026-12-14 02:22:28][202612081937322cf3f0db8d164507]")
        later = other.replace("2026-12-14 02:22:28", "2027-01-01 10:00:00").replace(
            "202612081937322cf3f0db8d164507", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        self.assertEqual(rld.signature_for("zclaude", "no-session-evidence", other),
                         rld.signature_for("zclaude", "no-session-evidence", later))


if __name__ == "__main__":
    unittest.main()
