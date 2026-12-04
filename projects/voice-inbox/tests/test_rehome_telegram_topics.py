#!/usr/bin/env python3
"""WP-A re-home script tests (2026-11-16 telegram-rehome wave, spec §2 WP-A).

Drives the REAL scripts/rehome_telegram_topics.py by subprocess against a
temp PA_HOME registry (harness pattern of tests/test_route_mint_guard.py —
real producer, no hand-built stand-ins). The successor-row shape literal is
copied VERBATIM from spec §1 (D1 successor row shape) and asserted
field-by-field in T2.

Spec tests: T1 dry-run writes nothing; T2 --apply full shape; T3 idempotence;
T4 name-collision merge; T5 strict-parse refusal.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys

import pytest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(TESTS_DIR, "..", "scripts", "rehome_telegram_topics.py")
CHAT = "-1000000000000"
REG = "telegram-topic-names.json"

# --- Spec §1 D1 successor row shape — copied VERBATIM (placeholder tokens in
# angle brackets; the tests substitute concrete values) -----------------------
SHAPE_LITERAL = """{
  "name": "<original name, verbatim>",
  "description": "<original description or empty> (re-homed from telegram thread <oldThreadId>, telegram-rehome wave 2026-11-16)",
  "channel": "pwa",
  "kind": "<old kind when standing|ops; omitted when absent; NEVER 'bucket'>",
  "seed_id": "<old seed_id verbatim, when present>",
  "tokens": ["<old tokens verbatim>"],
  "area_id": "<old full key, e.g. -1000000000000_20670>",
  "lineage": { "parent": "<old full key>", "splitAt": "<apply-time ISO-8601 UTC>" }
}"""


def run_rehome(tmp_path, *args):
    env = dict(os.environ)
    env["PA_HOME"] = str(tmp_path)
    return subprocess.run([sys.executable, SCRIPT, *args], env=env,
                          capture_output=True, text=True, timeout=120)


def write_registry(tmp_path, registry):
    (tmp_path / REG).write_text(
        json.dumps(registry, indent=2, ensure_ascii=False), encoding="utf-8")


def read_registry(tmp_path):
    return json.loads((tmp_path / REG).read_text(encoding="utf-8"))


def reg_hash(tmp_path):
    return hashlib.sha256((tmp_path / REG).read_bytes()).hexdigest()


def incident_registry():
    """T2's registry: one telegram-stamped dict row (tokens, seed_id, kind
    standing, an unknown field), one absent-channel non-zero row, one legacy
    bare-string row, one kind:'ops' row, one already-rehomed pair (dead row +
    successor carrying its area_id — the Reading list shape), one chat-'0' row."""
    return {
        CHAT: {
            "20670": {"name": "Telecom Ops", "description": "Ops chatter",
                      "tokens": ["telecom", "ops"], "seed_id": "telecom-ops",
                      "kind": "standing", "channel": "telegram",
                      "guide_message_id": 4242},
            "111": {"name": "Missing Channel"},
            "112": "Legacy String Name",
            "113": {"name": "Ops Lane", "description": "", "kind": "ops",
                    "channel": "telegram"},
            "7822": {"name": "Reading list", "description": "Reading list alerts"},
        },
        "0": {
            "0": {"name": "Inbox", "description": "Reserved inbox lane",
                  "kind": "ops", "channel": "pwa"},
            "1": {"name": "Reading list",
                  "description": "Reading list alert cards (re-homed from telegram "
                                 "thread 7822, telegram-elimination wave "
                                 "2026-11-14)",
                  "channel": "pwa", "area_id": f"{CHAT}_7822"},
        },
    }


def assert_iso_utc(value):
    assert isinstance(value, str) and (value.endswith("Z") or "+00:00" in value), \
        f"splitAt must be ISO-8601 UTC, got {value!r}"


# --- T1 ----------------------------------------------------------------------

def test_t1_dry_run_writes_nothing_and_prints_map(tmp_path):
    write_registry(tmp_path, {
        CHAT: {"20670": {"name": "Telecom Ops", "description": "d",
                         "channel": "telegram"}},
        "0": {"0": {"name": "Inbox", "kind": "ops", "channel": "pwa"}},
    })
    before = reg_hash(tmp_path)
    proc = run_rehome(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert reg_hash(tmp_path) == before, "dry-run must write nothing"
    assert f"{CHAT}_20670 -> 0_0 (Telecom Ops)" in proc.stdout or \
        f"{CHAT}_20670 -> 0_1 (Telecom Ops)" in proc.stdout, proc.stdout
    assert "dead=1 rehomed=1 merged=0 already-done=0 skipped-hidden=0" in proc.stdout
    assert "APPLIED" not in proc.stdout


# --- T2 ----------------------------------------------------------------------

def test_t2_apply_full_shape(tmp_path):
    write_registry(tmp_path, incident_registry())
    before = reg_hash(tmp_path)
    proc = run_rehome(tmp_path, "--apply")
    assert proc.returncode == 0, proc.stderr
    assert "APPLIED" in proc.stdout
    assert "dead=5 rehomed=4 merged=0 already-done=1 skipped-hidden=0" in proc.stdout

    reg = read_registry(tmp_path)
    old = reg[CHAT]
    chat0 = reg["0"]

    # 4 new 0_<seq> rows (chat 0 held int keys 0 and 1 -> seqs start at 2).
    for seq in ("2", "3", "4", "5"):
        assert seq in chat0, f"missing minted successor 0_{seq}"

    def check_shape(row, *, name, description, kind=None, seed_id=None,
                    tokens=None, area_id):
        expected = {"name": name, "description": description, "channel": "pwa"}
        if kind is not None:
            expected["kind"] = kind
        if seed_id is not None:
            expected["seed_id"] = seed_id
        if tokens is not None:
            expected["tokens"] = tokens
        expected["area_id"] = area_id
        expected["lineage"] = {"parent": area_id, "splitAt": row["lineage"]["splitAt"]}
        assert row == expected, f"shape mismatch for {area_id}:\n got {row}\n want {expected}"
        assert_iso_utc(row["lineage"]["splitAt"])

    # telegram-stamped dict row -> 0_2, kind standing carried, tokens/seed_id verbatim
    check_shape(chat0["2"], name="Telecom Ops",
                description="Ops chatter (re-homed from telegram thread 20670, "
                            "telegram-rehome wave 2026-11-16)",
                kind="standing", seed_id="telecom-ops",
                tokens=["telecom", "ops"], area_id=f"{CHAT}_20670")
    # absent-channel row -> 0_3, empty description takes the sentence form
    check_shape(chat0["3"], name="Missing Channel",
                description="Re-homed from telegram thread 111, "
                            "telegram-rehome wave 2026-11-16.",
                area_id=f"{CHAT}_111")
    # legacy bare-string row -> 0_4
    check_shape(chat0["4"], name="Legacy String Name",
                description="Re-homed from telegram thread 112, "
                            "telegram-rehome wave 2026-11-16.",
                area_id=f"{CHAT}_112")
    # kind ops row -> 0_5, kind carried
    check_shape(chat0["5"], name="Ops Lane",
                description="Re-homed from telegram thread 113, "
                            "telegram-rehome wave 2026-11-16.",
                kind="ops", area_id=f"{CHAT}_113")
    # the Reading list pair: reported already-done, NOT re-minted (chat 0 kept 0,1 + 2..5)
    assert set(chat0) == {"0", "1", "2", "3", "4", "5"}
    assert chat0["1"]["area_id"] == f"{CHAT}_7822"

    # old rows: hidden + every original field intact (unknown field survives)
    assert old["20670"] == {"name": "Telecom Ops", "description": "Ops chatter",
                            "tokens": ["telecom", "ops"], "seed_id": "telecom-ops",
                            "kind": "standing", "channel": "telegram",
                            "guide_message_id": 4242, "hidden": True}
    assert old["111"] == {"name": "Missing Channel", "hidden": True}
    assert old["112"] == {"name": "Legacy String Name", "channel": "telegram",
                          "hidden": True}
    assert old["113"] == {"name": "Ops Lane", "description": "", "kind": "ops",
                          "channel": "telegram", "hidden": True}
    assert old["7822"] == {"name": "Reading list", "description": "Reading list alerts",
                           "hidden": True}
    # chat-'0' pre-existing rows untouched
    assert chat0["0"] == {"name": "Inbox", "description": "Reserved inbox lane",
                          "kind": "ops", "channel": "pwa"}
    assert reg_hash(tmp_path) != before


# --- T3 ----------------------------------------------------------------------

def test_t3_idempotent_second_apply(tmp_path):
    write_registry(tmp_path, incident_registry())
    proc1 = run_rehome(tmp_path, "--apply")
    assert proc1.returncode == 0, proc1.stderr
    after_first = reg_hash(tmp_path)
    proc2 = run_rehome(tmp_path, "--apply")
    assert proc2.returncode == 0, proc2.stderr
    assert "dead=5 rehomed=0 merged=0 already-done=5 skipped-hidden=0" in proc2.stdout
    assert reg_hash(tmp_path) == after_first, "second apply must not rewrite"
    assert "APPLIED" not in proc2.stdout


# --- T4 ----------------------------------------------------------------------

def test_t4_name_collision_merges_into_live_lane(tmp_path):
    write_registry(tmp_path, {
        "-100": {"5": {"name": "Reports", "description": "old reports"}},
        "0": {"0": {"name": "Reports", "description": "live lane",
                    "channel": "pwa"}},
    })
    proc = run_rehome(tmp_path, "--apply")
    assert proc.returncode == 0, proc.stderr
    assert "-100_5 -> merged-into 0_0 (Reports)" in proc.stdout
    assert "dead=1 rehomed=0 merged=1 already-done=0 skipped-hidden=0" in proc.stdout
    assert "APPLIED" in proc.stdout
    reg = read_registry(tmp_path)
    assert set(reg["0"]) == {"0"}, "no new lane may be minted on a name match"
    assert reg["0"]["0"] == {"name": "Reports", "description": "live lane",
                             "channel": "pwa"}
    assert reg["-100"]["5"] == {"name": "Reports", "description": "old reports",
                                "hidden": True}


# --- T5 ----------------------------------------------------------------------

def test_t5_corrupt_registry_refused_and_untouched(tmp_path):
    corrupt = b"{not json at all"
    (tmp_path / REG).write_bytes(corrupt)
    before = reg_hash(tmp_path)
    proc = run_rehome(tmp_path, "--apply")
    assert proc.returncode != 0, proc.stdout
    assert reg_hash(tmp_path) == before, "a refused run must not touch the file"
