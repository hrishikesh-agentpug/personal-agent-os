"""Tests for pa/scripts/pii_terms_build.py with synthetic sources.

All fixture terms are invented and assembled at runtime from fragments, so
this file itself carries no matchable literal.
"""
import importlib.util
import io
import json
import os
import re
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr

PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                    "pii_terms_build.py")
_spec = importlib.util.spec_from_file_location("pii_terms_build", PATH)
tb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tb)

PERSON = "Zor" + "blax Quim" + "by"
PERSON2 = "Vel" + "mora Ostrand"
HOST = "kes" + "trel-lab-07"
SSID = "Tum" + "bleweed5G"
ORG = "Gran" + "ite Holloway"
EMAIL = "zq" + "uimby@mail" + ".invalid"


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        rc = tb.main(argv)
    return rc, out.getvalue(), err.getvalue()


class TermsBuildTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = self.tmp.name
        self.out = os.path.join(self.d, "pii-tripwires.txt")
        self.kb = self._w("people.md",
            "# People\n\n## %s\n\n| Name | Role |\n|---|---|\n| %s | friend |\n"
            "Reach **%s** at %s\n" % (PERSON, PERSON2, PERSON2, EMAIL))
        self.kv = self._w("config.yaml",
            "name: %s\nssid: %s\nenabled: true\ndisplay_name: abc\ncompany: '%s'\nhome: x\n"
            % (PERSON, SSID, ORG))
        self.ssh = self._w("ssh_config",
            "Host %s *\n  HostName %s.example.invalid\n  User root\n" % (HOST, HOST))
        self.args = ["--out", self.out, "--source", "kb-people:" + self.kb,
                     "--source", "kv:" + self.kv, "--source", "ssh-config:" + self.ssh]

    def tearDown(self):
        self.tmp.cleanup()

    def _w(self, name, text):
        p = os.path.join(self.d, name)
        with open(p, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        return p

    def _read(self, p=None):
        with open(p or self.out, encoding="utf-8", newline="") as f:
            return f.read()

    def _terms(self):
        return [PERSON, PERSON2, HOST, SSID, ORG, EMAIL]

    def test_stdout_is_one_counts_line_without_terms(self):
        rc, out, err = run(self.args)
        self.assertEqual(rc, 0)
        self.assertEqual(len(out.splitlines()), 1)
        self.assertRegex(out, r"^terms: sources=3 candidates=\d+ kept=\d+ new=\d+ "
                              r"excluded=0 short=\d+ common=\d+ block=\d+\n$")
        for term in self._terms():
            self.assertNotIn(term.lower(), (out + err).lower())

    def test_dates_are_not_phone_terms_but_phones_are(self):
        # A "last contact 2026-11-03" line in a KB must not put a date into the
        # tripwire list (every changelog line would then hit); a phone number stays.
        phone = "+1 415 " + "555 0" + "100"
        kb = self._w("dated.md", "## " + PERSON + "\nLast contact 2026-11-03, again 03/11/2026 and 2026.11.03; call " + phone + "\n")
        rc, out, _ = run(["--out", self.out, "--source", "kb-people:" + kb])
        self.assertEqual(rc, 0)
        block = self._read()
        for d in (r"2026-11-03", r"03/11/2026", r"2026.11.03"):
            self.assertNotIn(re.escape(d), block)
        self.assertIn(re.escape(phone), block)

    def test_generic_heading_words_are_common_not_terms(self):
        kb = self._w("heads.md", "# People\n## Friends\n## " + PERSON + "\n")
        rc, out, _ = run(["--out", self.out, "--source", "kb-people:" + kb])
        self.assertEqual(rc, 0)
        block = self._read()
        self.assertNotIn("People", block)
        self.assertNotIn("Friends", block)
        self.assertIn(re.escape(PERSON), block)
        self.assertRegex(out, r"common=[2-9]")

    def test_second_run_is_idempotent(self):
        run(self.args)
        first = self._read()
        rc, out, _ = run(self.args)
        self.assertIn(" new=0 ", out)
        self.assertEqual(self._read(), first)

    def test_manual_lines_survive_and_are_not_repeated(self):
        manual = "# mine\nzzmanual\\d+\n" + tb.term_regex(PERSON) + "\n"
        with open(self.out, "w", newline="") as f:
            f.write(manual)
        run(self.args)
        txt = self._read()
        self.assertTrue(txt.startswith(manual))
        self.assertEqual(txt.count(re.escape(PERSON)), 1)  # manual line only
        run(self.args)
        self.assertTrue(self._read().startswith(manual))
        # rerun with the block replaced in the middle keeps trailing lines
        txt = self._read()
        with open(self.out, "w", newline="") as f:
            f.write(txt + "trailing-line\n")
        run(self.args)
        self.assertTrue(self._read().endswith("trailing-line\n"))

    def test_exclude_file_entries_absent(self):
        ex = self._w("ex.txt", "# c\n%s\n" % ORG.upper())
        rc, out, _ = run(self.args + ["--exclude-file", ex])
        self.assertIn(" excluded=1 ", out)
        self.assertNotIn(re.escape(ORG), self._read())

    def test_every_person_and_host_term_is_matched(self):
        run(self.args)
        pats = [re.compile(l, re.I) for l in self._read().splitlines()
                if l and not l.startswith("#")]
        for term in (PERSON, PERSON2, HOST, SSID, EMAIL):
            self.assertTrue(any(p.search("x " + term + ".") for p in pats), "unmatched fixture term")
        # boundary: embedded in a longer word must not match
        self.assertFalse(any(p.search("a" + PERSON + "z") for p in pats))

    def test_short_term_dropped(self):
        rc, out, _ = run(self.args)
        self.assertNotIn("abc", self._read())
        self.assertRegex(out, r"short=[1-9]")

    def test_stoplist_and_short_digits(self):
        lines = self._w("l.txt", "root\nwindows\n123456\n1234567890\n")
        rc, out, _ = run(["--out", self.out, "--source", "lines:" + lines])
        txt = self._read()
        self.assertNotIn("root", txt)
        self.assertNotIn("123456\\b", txt)
        self.assertIn("1234567890", txt)
        self.assertRegex(out, r"common=2")

    def test_json_nested_and_tailscale(self):
        j = self._w("c.json", json.dumps({"a": [{"display_name": PERSON2, "n": "skipme1"}]}))
        ts = self._w("ts.json", json.dumps({"Self": {"HostName": HOST, "DNSName": "box9x.tailnet-q.ts.net."}}))
        rc, out, _ = run(["--out", self.out, "--source", "json:" + j, "--source", "tailscale:" + ts])
        txt = self._read()
        self.assertIn(re.escape(PERSON2), txt)
        self.assertIn(re.escape("box9x"), txt)
        self.assertNotIn("skipme1", txt)

    def test_tool_section_names_are_not_terms_but_profile_names_are(self):
        # workers/models/providers/skills list public software names; a person's
        # name elsewhere in the same file stays a term.
        tool1, tool2, tool3 = "Quo" + "rbit", "Fen" + "dral", "Mur" + "plex"
        kv = self._w("tools.yaml",
            "workers:\n  - name: %s\n    worker: %s\n    model: %s\n    provider: %s\n"
            "models:\n  fast:\n    name: %s\nprofile:\n  name: %s\n  display_name: %s\n"
            % (tool1, tool2, tool3, tool1, tool2, PERSON, PERSON2))
        rc, out, _ = run(["--out", self.out, "--source", "kv:" + kv])
        self.assertEqual(rc, 0)
        txt = self._read()
        for t in (tool1, tool2, tool3):
            self.assertNotIn(re.escape(t), txt)
        self.assertIn(re.escape(PERSON), txt)
        self.assertIn(re.escape(PERSON2), txt)

    def test_tool_key_names_never_sourced_even_at_top_level(self):
        t = "Zan" + "thic"
        kv = self._w("keys.yaml", "worker_name: %s\nmodel_name: %s\nprovider_name: %s\nskill_name: %s\n" % (t, t, t, t))
        run(["--out", self.out, "--source", "kv:" + kv])
        self.assertNotIn(re.escape(t), self._read())

    def test_json_tool_sections_skipped(self):
        tool = "Quo" + "rbit"
        j = self._w("t.json", json.dumps({"workers": [{"name": tool, "model": tool}],
                                          "profile": {"name": PERSON}}))
        run(["--out", self.out, "--source", "json:" + j])
        txt = self._read()
        self.assertNotIn(re.escape(tool), txt)
        self.assertIn(re.escape(PERSON), txt)

    def test_scanner_dictionary_entries_are_not_terms(self):
        spec = importlib.util.spec_from_file_location(
            "ci_for_terms_test", os.path.join(os.path.dirname(PATH), "pii_ci_scan.py"))
        ci = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ci)
        word = re.sub(r"\\(.)", r"\1", ci._FINANCIAL_INSTITUTIONS[0])
        kb = self._w("inst.md", "## " + word + "\n\n## " + PERSON + "\n")
        rc, out, _ = run(["--out", self.out, "--source", "kb-people:" + kb])
        txt = self._read()
        self.assertNotIn(re.escape(word), txt)
        self.assertIn(re.escape(PERSON), txt)
        self.assertRegex(out, r"common=[1-9]")

    def test_person_account_sources_keep_dictionary_and_date_shaped_terms(self):
        # The public-dictionary and date filters apply to KB headings only: a
        # person/account/device source (kv, json, lines) may legitimately hold a
        # name equal to an institution word or an account number shaped like a date.
        spec = importlib.util.spec_from_file_location(
            "ci_for_terms_test2", os.path.join(os.path.dirname(PATH), "pii_ci_scan.py"))
        ci = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ci)
        word = re.sub(r"\\(.)", r"\1", ci._FINANCIAL_INSTITUTIONS[0])
        shaped = "1234-56-78"
        kv = self._w("p.yaml", "profile:\n  display_name: %s\n" % word)
        lines = self._w("a.txt", shaped + "\n")
        rc, out, _ = run(["--out", self.out, "--source", "kv:" + kv, "--source", "lines:" + lines])
        self.assertEqual(rc, 0)
        txt = self._read()
        self.assertIn(re.escape(word), txt)
        self.assertIn(re.escape(shaped), txt)

    def test_date_shaped_headings_are_never_terms(self):
        kb = self._w("dates.md", "## 2026-11-08\n\n**2026-11-30** shipped; **%s** called\n\n| 2026-12-01 | x |\n|---|---|\n" % PERSON)
        rc, out, _ = run(["--out", self.out, "--source", "kb-people:" + kb])
        txt = self._read()
        for d in ("2026-11-08", "2026-11-30", "2026-12-01"):
            self.assertNotIn(re.escape(d), txt)
        self.assertIn(re.escape(PERSON), txt)

    def test_output_mode_and_pre_split_copy_once(self):
        with open(self.out, "w", newline="\n") as f:
            f.write("legacy-line\n")
        run(self.args)
        pre = self.out + ".pre-split"
        self.assertEqual(self._read(pre), "legacy-line\n")
        run(self.args)
        self.assertEqual(self._read(pre), "legacy-line\n")
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(os.stat(self.out).st_mode), 0o600)

    def test_dry_run_writes_nothing(self):
        rc, out, _ = run(self.args + ["--dry-run"])
        self.assertEqual(rc, 0)
        self.assertFalse(os.path.exists(self.out))

    def test_missing_source_skips_on_stderr(self):
        rc, out, err = run(["--out", self.out, "--source", "lines:" + os.path.join(self.d, "nope")])
        self.assertEqual(rc, 0)
        self.assertEqual(err, "skip lines missing\n")
        self.assertEqual(len(out.splitlines()), 1)

    def test_error_names_path_and_line_not_value(self):
        bad = self._w("bad.json", '{\n  "name": ' + PERSON + ',\n}')
        rc, out, err = run(["--out", self.out, "--source", "json:" + bad])
        self.assertEqual(rc, 2)
        self.assertIn(bad, err)
        self.assertRegex(err, r"line \d+")
        self.assertNotIn(PERSON.lower(), err.lower())

    def test_kb_people_auto_uses_notes_roots(self):
        root = os.path.join(self.d, "notes")
        os.makedirs(os.path.join(root, "Ecosystem KB"))
        with open(os.path.join(root, "Ecosystem KB", "People & Contacts.md"), "w") as f:
            f.write("## %s\n" % PERSON2)
        old = {k: os.environ.get(k) for k in ("PA_NOTES_ROOT", "PA_HOME")}
        os.environ["PA_NOTES_ROOT"] = root
        os.environ["PA_HOME"] = os.path.join(self.d, "home")
        try:
            rc, out, _ = run(["--out", self.out, "--source", "kb-people:auto"])
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertIn("sources=1", out)
        self.assertIn(re.escape(PERSON2), self._read())


if __name__ == "__main__":
    unittest.main()
