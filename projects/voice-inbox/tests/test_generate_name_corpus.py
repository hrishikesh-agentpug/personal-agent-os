#!/usr/bin/env python3
"""Tests for generate_name_corpus.py (NN1 WP-A generator).

Ported 2026-11-28 from the Windows install's commit 524d2f6b, adapted to the
Mac generator's parameter-passing API (module functions take `home`/paths;
nothing is monkeypatched through module-level path constants).

WP2 (2026-11-24): source #4 — the Ecosystem KB contact roster
(PA_KB_PEOPLE_PATH / the Windows-only default, bold-lead
'**Full Name** — ...' entries) — and output ordering: extras-file terms
first (in extras-file order), then the memory+KB-derived entries sorted,
case-insensitively deduped with extras winning. All tests run against tmp
sources via monkeypatched resolver functions; the real memory dirs, KB file,
extras files and the output corpus are never touched.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import generate_name_corpus as gnc


@pytest.fixture()
def isolated_sources(tmp_path, monkeypatch):
    """Point every generator source at tmp paths (memory dir empty by default)."""
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    extras = tmp_path / "name_corpus.extra.txt"
    kb = tmp_path / "kb-people.md"
    out = tmp_path / "name_corpus.json"
    monkeypatch.setattr(gnc, "memory_dirs", lambda home: [memory_dir])
    monkeypatch.setattr(gnc, "extra_paths", lambda home: [extras])
    monkeypatch.setattr(gnc, "kb_people_path", lambda: kb)
    return tmp_path, memory_dir, extras, kb, out


def write_extras(extras: Path, terms):
    extras.write_text("\n".join(terms) + "\n", encoding="utf-8")


class TestKbPeoplePath:
    """The KB roster path: env wins; unset env means None (silent skip)."""

    def test_env_var_wins(self, tmp_path, monkeypatch):
        env_kb = tmp_path / "env-kb.md"
        monkeypatch.setenv("PA_KB_PEOPLE_PATH", str(env_kb))
        assert gnc.kb_people_path() == env_kb

    def test_none_when_no_env(self, tmp_path, monkeypatch):
        monkeypatch.delenv("PA_KB_PEOPLE_PATH", raising=False)
        monkeypatch.delenv("PA_NOTES_ROOT", raising=False)
        assert gnc.kb_people_path() is None

    def test_notes_root_derived_default(self, tmp_path, monkeypatch):
        """PA_KB_PEOPLE_PATH unset + PA_NOTES_ROOT set: the roster is read from
        the notes vault's generic subpath, only when the file exists there."""
        monkeypatch.delenv("PA_KB_PEOPLE_PATH", raising=False)
        monkeypatch.setenv("PA_NOTES_ROOT", str(tmp_path / "vault"))
        roster = tmp_path / "vault" / "Ecosystem KB" / "People & Contacts.md"
        assert gnc.kb_people_path() is None  # no file yet -> silent skip
        roster.parent.mkdir(parents=True)
        roster.write_text("**Some Name** — desc\n", encoding="utf-8")
        assert gnc.kb_people_path() == roster


class TestKbExtraction:
    def test_bold_lead_names_and_tokens_extracted(self, isolated_sources):
        tmp_path, _, _, kb, _ = isolated_sources
        kb.write_text(
            "# People & Contacts\n"
            "\n"
            "**Jovann Valkira** — Former manager at Microsoft.\n"
            "**ZoomCrate Vendors (May 6, 2026)** ? LeadSquared buyer lead.\n",
            encoding="utf-8",
        )
        names = gnc.build_names(tmp_path)
        assert "Jovann Valkira" in names
        assert "Jovann" in names
        assert "Valkira" in names

    def test_stopword_bold_lead_contributes_nothing(self, isolated_sources):
        tmp_path, _, _, kb, _ = isolated_sources
        kb.write_text(
            "**Wife** — Miravel Quessan, a family member.\n"
            "**Vendors** — kitchen suppliers.\n"
            "**Recruiter** — reached out about a role.\n",
            encoding="utf-8",
        )
        assert gnc.build_names(tmp_path) == []

    def test_missing_kb_path_is_skipped_other_sources_still_extracted(
        self, isolated_sources
    ):
        tmp_path, memory_dir, extras, kb, _ = isolated_sources
        write_extras(extras, [])
        (memory_dir / "MEMORY.md").write_text(
            "- [Miravel Garden Plans](miravel-garden-plans.md)\n", encoding="utf-8"
        )
        names = gnc.build_names(tmp_path)  # must not raise
        assert "Miravel" in names

    def test_kb_entry_case_insensitively_deduped_against_extras(
        self, isolated_sources
    ):
        tmp_path, _, extras, kb, _ = isolated_sources
        write_extras(extras, ["Kessina"])
        kb.write_text("**Kessina** — Mother.\n", encoding="utf-8")
        assert gnc.build_names(tmp_path).count("Kessina") == 1


class TestOutputOrdering:
    def test_extras_lead_then_sorted_derived_entries(self, isolated_sources):
        tmp_path, memory_dir, extras, _, _ = isolated_sources
        write_extras(extras, ["Zebra"])
        (memory_dir / "MEMORY.md").write_text(
            "- [Alpha Note](alpha.md)\n", encoding="utf-8"
        )
        assert gnc.build_names(tmp_path) == ["Zebra", "Alpha"]

    def test_extras_keep_their_own_file_order(self, isolated_sources):
        tmp_path, _, extras, _, _ = isolated_sources
        write_extras(extras, ["COROS", "ZoomCrate", "Sorvina"])
        assert gnc.build_names(tmp_path) == ["COROS", "ZoomCrate", "Sorvina"]

    def test_derived_group_stays_sorted_after_extras(self, isolated_sources):
        tmp_path, _, extras, kb, _ = isolated_sources
        write_extras(extras, ["Zebra"])
        kb.write_text(
            "**Beta Person** — colleague.\n**Alpha Person** — colleague.\n",
            encoding="utf-8",
        )
        names = gnc.build_names(tmp_path)
        # titlecase_entries emits joined entries AND individual tokens, so the
        # loose token "Person" trails the derived group.
        assert names == [
            "Zebra",
            "Alpha",
            "Alpha Person",
            "Beta",
            "Beta Person",
            "Person",
        ]


class TestCheckCorpus:
    def test_check_on_fresh_generated_corpus_exits_zero(self, isolated_sources):
        tmp_path, _, extras, _, out = isolated_sources
        write_extras(extras, ["ZoomCrate"])
        assert gnc.write_corpus(out, tmp_path) == 0
        assert gnc.check_corpus(out) == 0
