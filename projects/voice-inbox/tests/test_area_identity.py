#!/usr/bin/env python3
"""WP-D21 (unified-routing-brain phase D, spec §4.25 / §2.9): the python
proposal-bucket twin (`route_task._proposal_bucket_key`) and the area
identity resolver (`topic_consolidation.area_id_of`).

AI1 pins the §2.9 twin fixtures verbatim; AI2 pins twin equality against the
LIVE consolidation reader (`_resolve_bucket`); AI5 pins the twin-equality
caveat registries (RA3d) on the AUTHORITATIVE python side; AI3 pins
`area_id_of`; AI4 pins the chat-0 routing path end to end through
`_bucket_key_for_chat(0)` over a real registry file in a temp PA_HOME.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
sys.path.insert(0, str(HERE.parent.parent.parent / "pa" / "scripts"))

import route_task as rt  # noqa: E402
import topic_consolidation as tc  # noqa: E402

# §2.9 twin fixture (asserted verbatim; the same JSON the TS side asserts).
FIXTURES = [
    ({"-1001234567890": {"0": {"name": "General"}, "7": {"name": "Reports"}},
      "0": {"0": {"name": "Inbox", "channel": "pwa", "kind": "ops"}}},
     "-1001234567890_0"),
    ({"-1001234567890": {"7": {"name": "Reports"}},
      "0": {"0": {"name": "Inbox", "channel": "pwa", "kind": "ops"}}},
     "0_0"),
    ({"-1001234567890": {"0": {"name": "General"},
                         "42": {"name": "Miscellaneous", "kind": "bucket"}},
      "0": {"0": {"name": "Inbox"}}},
     "-1001234567890_42"),
    ({"-1001234567890": {"7": {"name": "Reports"}}},
     None),
]

# §4.24 RA3d registries: the shapes where the TS twin (reading PARSED rows)
# diverges from the raw-registry python reads. Expected values here are the
# AUTHORITATIVE python side (spec §2.9: python / _resolve_bucket).
RA3D = [
    ({"-1001234567890": {"0": {"name": "General"},
                         "42": {"kind": "bucket"},
                         "7": {"kind": "bucket"}}},
     "-1001234567890_7"),
    ({"-1001234567890": {"0": ""},
      "0": {"0": {"name": "Inbox"}}},
     "-1001234567890_0"),
    ({"-1001234567890": {"0": "Legacy Name"},
      "0": {"0": {"name": "Inbox"}}},
     "-1001234567890_0"),
]


def test_ai1_proposal_bucket_key_matches_section_2_9_fixtures():
    for registry, expected in FIXTURES:
        assert rt._proposal_bucket_key(registry) == expected, registry


def test_ai2_twin_key_equals_live_consolidation_reader():
    for registry, _expected in FIXTURES:
        assert tc._resolve_bucket(registry)[0] == rt._proposal_bucket_key(registry), registry


def test_ai5_ra3d_registries_twin_equality_on_the_python_side():
    for registry, expected in RA3D:
        assert rt._proposal_bucket_key(registry) == expected, registry
        assert rt._proposal_bucket_key(registry) == tc._resolve_bucket(registry)[0], registry


def test_ai3_area_id_of_prefers_area_id_then_seed_id_then_own_key():
    assert tc.area_id_of("-1001234567890", "5", {"area_id": "x", "seed_id": "y"}) == "x"
    assert tc.area_id_of("-1001234567890", "5", {"seed_id": "y"}) == "y"
    assert tc.area_id_of("-1001234567890", "5", {}) == "-1001234567890_5"
    assert tc.area_id_of("-1001234567890", "5", "Plain") == "-1001234567890_5"


def test_ai4_chat_zero_resolves_the_registry_bucket_key(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "telegram-topic-names.json").write_text(
        json.dumps(FIXTURES[1][0]), encoding="utf-8")
    assert rt._bucket_key_for_chat(0) == "0_0"
