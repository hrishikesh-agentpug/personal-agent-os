#!/usr/bin/env python3
"""Writer-side demux (channel wave W2 WP-3; gates G3.1–G3.5 + contract v5,
plus the telegram-residue sweep's dead-target refusal, 2026-11-17).

route_task.py's append_route_entry/append_route_entry_once resolve the
(chat_id, thread_id) destination's channel via the registry + channels:
block and write into that channel's OWN queue file — route-queue.jsonl
(the frozen telegram-era file, kept untouched) or route-queue-pwa.jsonl
(the engine drain). A target whose registry row carries a re-home marker
(`channel: 'telegram'` stamp or `hidden: true` — the WP-C park gate) is
DEAD and FAILS LOUD: route-queue.jsonl is a dead write target post-excision,
so that append refuses via the structured fail() contract and the task falls
to the caller's bucket/park machinery. An ABSENT-channel legacy row (the
fixture-canon legitimate target; zero such rows in the live registry
post-re-home) keeps the HEAD-identical passthrough. A literally disabled
channel demotes to the other channel's default_conversation and stamps
fallback_from as the LAST key — demotion INTO a marker-dead key is refused
(unchanged own-file write + [WARN]). Any demotion failure writes the entry
unchanged to the resolved channel's own file with a [WARN] — never a silent
drop. These tests call the module functions directly against a scratch
PA_HOME (same convention as test_channel_mint.py's in-process suite).
"""

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import route_task  # noqa: E402

pytestmark = pytest.mark.skipif(
    __import__("importlib").util.find_spec("yaml") is None,
    reason="channels: demux tests need PyYAML (load_channels_config)",
)


def _entry(task_id="vi-0123456789ab", ref_id="s-aabbccddeeff",
           chat_id=0, thread_id=5, **extra):
    e = {
        "q_id": "rq-0123456789ab",
        "ts": "2026-09-26T00:00:00Z",
        "task_id": task_id,
        "tenant_id": "t-0123456789ab",
        "chat_id": chat_id,
        "thread_id": thread_id,
        "text": f"[Voice inbox task {task_id}] Request: demux me.",
        "ref_id": ref_id,
    }
    e.update(extra)
    return e


def _seed_registry(pa_home: Path, registry: dict) -> None:
    (pa_home / "telegram-topic-names.json").write_text(
        json.dumps(registry), encoding="utf-8")


def _seed_config(pa_home: Path, yaml_text: str) -> None:
    (pa_home / "config.yaml").write_text(yaml_text, encoding="utf-8")


def _queue_lines(path: Path) -> list[str]:
    if not path.exists():
        return []
    return [l for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def test_pwa_entry_lands_in_pwa_file(tmp_path, monkeypatch):
    """G3.1: chat 0 resolves pwa ⇒ append lands in route-queue-pwa.jsonl and
    the telegram file carries ZERO lines."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"0": {"5": {"name": "Inbox"}}})
    route_task.append_route_entry(_entry())
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    assert len(pwa) == 1
    assert json.loads(pwa[0])["task_id"] == "vi-0123456789ab"
    assert tg == []


def test_marker_dead_target_fails_loud_never_writes_dead_file(tmp_path, monkeypatch, capsys):
    """telegram-residue sweep (2026-11-17): a re-home-marker row (explicit
    `channel: 'telegram'` stamp) that still carries a telegram destination
    escaped remap_dead_destination — the append FAILS LOUD (the structured
    fail() contract), the task falls to the caller's existing bucket/park
    path, and route-queue.jsonl is never written."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100111": {"29": {"name": "Work", "channel": "telegram"}}})
    with pytest.raises(SystemExit) as ei:
        route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    assert ei.value.code == 1
    captured = capsys.readouterr()
    assert "-100111_29" in captured.out  # the structured {"ok": false} audit note
    assert _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl") == []
    assert _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl") == []


def test_absent_channel_legacy_target_keeps_head_passthrough(tmp_path, monkeypatch):
    """The fixture-canon shape: an ABSENT-channel legacy row outside chat 0
    classifies telegram by the W1 scope rule but carries NO re-home marker —
    HEAD-identical passthrough into route-queue.jsonl (zero such rows exist
    in the live registry post-re-home; the marker rows are the sweep's
    refusal class)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {})
    route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(tg) == 1
    assert json.loads(tg[0])["chat_id"] == -100111
    assert pwa == []


def test_marker_dead_entry_once_fails_loud_too(tmp_path, monkeypatch):
    """Same refusal on the once-dedup writer — no dead-file write either arm."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100111": {"29": {"name": "Work", "hidden": True}}})
    with pytest.raises(SystemExit):
        route_task.append_route_entry_once(_entry(chat_id=-100111, thread_id=29))
    assert _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl") == []
    assert _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl") == []


def test_pwa_disabled_never_demotes_into_marker_dead_queue(tmp_path, monkeypatch, capsys):
    """G3.2 (sweep reshape): pwa enabled:false + a MARKER-DEAD telegram
    default_conversation — the demotion target is the DEAD telegram queue, so
    demotion is refused: the entry lands UNCHANGED in route-queue-pwa.jsonl
    with a [WARN], no fallback_from, and route-queue.jsonl stays empty."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"5": {"name": "Inbox"}},
        "-100111": {"0": {"name": "General", "channel": "telegram"}},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  pwa:\n"
                 "    enabled: false\n"
                 "  telegram:\n"
                 '    default_conversation: "-100111_0"\n')
    route_task.append_route_entry(_entry())
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert tg == [], "demotion never writes into a marker-dead target"
    assert len(pwa) == 1
    line = json.loads(pwa[0])
    assert line["chat_id"] == 0
    assert line["thread_id"] == 5
    assert "fallback_from" not in line
    assert "[WARN]" in capsys.readouterr().err


def test_pwa_disabled_demotes_into_absent_channel_target_like_head(tmp_path, monkeypatch):
    """G3.2 HEAD identity: pwa enabled:false + an ABSENT-channel telegram
    default_conversation (no re-home marker) demotes exactly as HEAD — the
    line lands in route-queue.jsonl with the default's ids and
    "fallback_from":"0_5" as the LAST JSON key."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"5": {"name": "Inbox"}},
        "-100111": {"0": "General"},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  pwa:\n"
                 "    enabled: false\n"
                 "  telegram:\n"
                 '    default_conversation: "-100111_0"\n')
    route_task.append_route_entry(_entry())
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(tg) == 1
    line = json.loads(tg[0])
    assert line["chat_id"] == -100111
    assert line["thread_id"] == 0
    assert line["fallback_from"] == "0_5"
    assert tg[0].rstrip("\n").endswith('"fallback_from":"0_5"}')
    assert pwa == []


def test_marker_dead_target_refused_even_with_valid_pwa_default(tmp_path, monkeypatch):
    """G3.3 (sweep reshape): the TARGET itself carries a re-home marker —
    the refusal fires BEFORE any demotion, even though pwa carries a valid
    default_conversation. A dead key is never delivered under a new name."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": {"name": "Work", "channel": "telegram"}},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 "    enabled: false\n"
                 "  pwa:\n"
                 '    default_conversation: "0_0"\n')
    with pytest.raises(SystemExit):
        route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert tg == []
    assert pwa == []


def test_telegram_disabled_demotes_to_pwa_default(tmp_path, monkeypatch):
    """G3.3 (HEAD identity, absent-channel shape): a telegram-classified
    target WITHOUT a re-home marker whose channel block is literally disabled
    demotes to the pwa default_conversation exactly as HEAD — the line lands
    in route-queue-pwa.jsonl with fallback_from set."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": "Work"},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 "    enabled: false\n"
                 "  pwa:\n"
                 '    default_conversation: "0_0"\n')
    route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    assert len(pwa) == 1
    line = json.loads(pwa[0])
    assert line["chat_id"] == 0
    assert line["thread_id"] == 0
    assert line["fallback_from"] == "-100111_29"
    assert pwa[0].rstrip("\n").endswith('"fallback_from":"-100111_29"}')
    assert tg == []


def test_both_disabled_writes_unchanged_with_warn(tmp_path, monkeypatch, capsys):
    """G3.4: both channels enabled:false ⇒ the entry lands UNCHANGED in its
    own resolved file (no silent drop) and a [WARN] is logged."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"0": {"5": {"name": "Inbox"}}})
    _seed_config(tmp_path,
                 "channels:\n"
                 "  pwa:\n"
                 "    enabled: false\n"
                 "  telegram:\n"
                 "    enabled: false\n")
    route_task.append_route_entry(_entry())
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    assert len(pwa) == 1
    line = json.loads(pwa[0])
    assert line["chat_id"] == 0 and line["thread_id"] == 5
    assert "fallback_from" not in line
    assert tg == []
    assert "[WARN]" in capsys.readouterr().err


def test_demote_refused_when_default_resolves_same_channel(tmp_path, monkeypatch, capsys):
    """telegram disabled but pwa.default_conversation names a key that
    resolves TELEGRAM ⇒ demotion refused, entry unchanged in the telegram
    file (never an invented destination)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": "Work", "7": "Other"},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 "    enabled: false\n"
                 "  pwa:\n"
                 '    default_conversation: "-100111_7"\n')
    route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(tg) == 1
    line = json.loads(tg[0])
    assert line["chat_id"] == -100111 and line["thread_id"] == 29
    assert "fallback_from" not in line
    assert pwa == []
    assert "[WARN]" in capsys.readouterr().err


def test_dedup_scans_the_resolved_file(tmp_path, monkeypatch):
    """G3.5: append_route_entry_once dedups against the RESOLVED file — a
    pwa-targeted (task_id, ref_id) already in route-queue-pwa.jsonl means
    False, and no second line appears in either file."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"0": {"5": {"name": "Inbox"}}})
    entry = _entry()
    assert route_task.append_route_entry_once(dict(entry)) is True
    assert route_task.append_route_entry_once(dict(entry)) is False
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    assert len(pwa) == 1
    assert tg == []


def test_resolve_failure_falls_back_to_telegram(tmp_path, monkeypatch):
    """D-guard: a channel-resolution failure falls toward the incumbent —
    the entry lands in route-queue.jsonl unchanged (HEAD-identical; no entry,
    so no re-home marker can gate the refusal)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"0": {"5": {"name": "Inbox"}}})

    def _boom(key):
        raise RuntimeError("registry exploded")

    monkeypatch.setattr(route_task, "resolve_conversation_channel", _boom)
    route_task.append_route_entry(_entry())
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(tg) == 1
    assert json.loads(tg[0])["chat_id"] == 0
    assert pwa == []


def test_fallback_from_is_the_last_serialized_key(tmp_path, monkeypatch):
    """Contract v5 byte-order pin: on a demoted entry _queue_line emits
    fallback_from AFTER every v4 optional key."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"5": {"name": "Inbox"}},
        "-100111": {"0": "General"},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  pwa:\n"
                 "    enabled: false\n"
                 "  telegram:\n"
                 '    default_conversation: "-100111_0"\n')
    route_task.append_route_entry(
        _entry(chat_id=0, thread_id=5, kind="steer",
               steer_mode="queue", steer_conversation="vi-aabbccddeeff"))
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    assert len(tg) == 1
    assert tg[0].rstrip("\n").endswith(
        '"steer_conversation":"vi-aabbccddeeff","fallback_from":"0_5"}')


# --- D1: YAML dialect parity (2026-09-26 fix wave) ----------------------------
# The TS twin's `yaml` (npm) parse resolves the YAML 1.2 core schema; PyYAML's
# default safe_load resolves YAML 1.1. These pins assert the py twin resolves
# the channels: block exactly as the TS-verified table says: unquoted `0_0`
# stays the STRING "0_0" (1.1's int 0 broke the isinstance(str) demotion check
# and forked an entry into the wrong file); `no`/`off`/`yes`/`on` stay strings
# (enabled under the literal-false doctrine); `false` stays the real bool;
# `0x1F`/`05` still ints; `2026-09-26` stays a string.


def test_load_channels_config_uses_yaml12_scalar_resolution(tmp_path, monkeypatch):
    """D1: load_channels_config reads the block with 1.2 core scalar
    resolution — byte-identical verdicts to the TS twin's `yaml` parse."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_config(tmp_path,
                 "channels:\n"
                 "  pwa:\n"
                 "    enabled: no\n"
                 "    default_conversation: 0_0\n"
                 "    other: off\n"
                 "    under: 1_000\n"
                 "    hexed: 0x1F\n"
                 "    when: 2026-09-26\n"
                 "  telegram:\n"
                 "    enabled: false\n")
    cfg = route_task.load_channels_config()
    assert cfg["pwa"]["enabled"] == "no"            # 1.1 read: False
    assert cfg["pwa"]["other"] == "off"             # 1.1 read: False
    assert cfg["pwa"]["default_conversation"] == "0_0"  # 1.1 read: int 0
    assert cfg["pwa"]["under"] == "1_000"           # 1.1 read: int 1000
    assert cfg["pwa"]["hexed"] == 0x1F              # hex stays int, both dialects
    assert cfg["pwa"]["when"] == "2026-09-26"       # 1.1 read: date
    assert cfg["telegram"]["enabled"] is False


@pytest.mark.parametrize("word", ["no", "off", "No", "OFF", "yes", "on"])
def test_marker_dead_refusal_is_uniform_across_the_enabled_dialect(
        tmp_path, monkeypatch, word):
    """Sweep reshape of the D1 family: the target row carries the
    `channel: 'telegram'` stamp — the dead-target refusal fires for EVERY
    `enabled:` dialect word, because a marker-dead target never writes any
    queue file regardless of its config block. (`load_channels_config`'s 1.2
    scalar resolution itself stays pinned by the D1 test above; the
    absent-channel enabled-word behavior keeps HEAD's verdicts.)"""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": {"name": "Work", "channel": "telegram"}},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 f"    enabled: {word}\n"
                 "  pwa:\n"
                 "    default_conversation: 0_0\n")
    with pytest.raises(SystemExit):
        route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert tg == []
    assert pwa == []


def test_unquoted_0_0_default_conversation_marker_dead_target_refused(tmp_path, monkeypatch):
    """D1 end-to-end reshape: with a marker-dead target the demotion check
    (and its scalar dialect) is never reached — the refusal fires first,
    whatever the default_conversation's dialect."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": {"name": "Work", "channel": "telegram"}},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 "    enabled: false\n"
                 "  pwa:\n"
                 "    default_conversation: 0_0\n")   # unquoted — 1.1 saw int 0
    with pytest.raises(SystemExit):
        route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    assert tg == []
    assert pwa == []


def test_bogus_default_conversation_refuses_demotion_both_dialects(tmp_path, monkeypatch, capsys):
    """A default_conversation that fails <chat>_<thread> in EITHER dialect
    (bogus word, underscored number string, same-channel key) refuses the
    demotion identically — unchanged write + [WARN]."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": "Work"},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 "    enabled: false\n"
                 "  pwa:\n"
                 "    default_conversation: not_a_key\n")
    route_task.append_route_entry(_entry(chat_id=-100111, thread_id=29))
    tg = _queue_lines(tmp_path / "voice-inbox" / "route-queue.jsonl")
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(tg) == 1
    line = json.loads(tg[0])
    assert line["chat_id"] == -100111 and line["thread_id"] == 29
    assert "fallback_from" not in line
    assert pwa == []
    assert "[WARN]" in capsys.readouterr().err


# --- D2: caller-supplied fallback_from never reaches the wire ---------------


def test_caller_supplied_fallback_from_is_dropped_and_warned(tmp_path, monkeypatch, capsys):
    """D2: contract v5 — fallback_from is stamped ONLY by the demux on a
    successful demotion. A caller-set value is dropped with a [WARN] and
    never serialized (the TS twin makes it unrepresentable in the input)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"0": {"5": {"name": "Inbox"}}})
    route_task.append_route_entry(_entry(fallback_from="0_999"))
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(pwa) == 1
    assert "fallback_from" not in json.loads(pwa[0])
    assert '"fallback_from"' not in pwa[0]
    assert "[WARN]" in capsys.readouterr().err


def test_append_once_also_drops_caller_fallback_from(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"0": {"5": {"name": "Inbox"}}})
    assert route_task.append_route_entry_once(_entry(fallback_from="0_999")) is True
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(pwa) == 1
    assert '"fallback_from"' not in pwa[0]
    assert "[WARN]" in capsys.readouterr().err


def test_caller_fallback_from_does_not_corrupt_a_real_demotion(tmp_path, monkeypatch, capsys):
    """A caller-supplied fallback_from is warned-and-dropped even when the
    demux legitimately stamps its own resolved value — the wire carries the
    ORIGINAL key, never the caller's."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {
        "0": {"0": {"name": "Inbox"}},
        "-100111": {"29": "Work"},
    })
    _seed_config(tmp_path,
                 "channels:\n"
                 "  telegram:\n"
                 "    enabled: false\n"
                 "  pwa:\n"
                 '    default_conversation: "0_0"\n')
    route_task.append_route_entry(
        _entry(chat_id=-100111, thread_id=29, fallback_from="0_999"))
    pwa = _queue_lines(tmp_path / "voice-inbox" / "route-queue-pwa.jsonl")
    assert len(pwa) == 1
    assert pwa[0].rstrip("\n").endswith('"fallback_from":"-100111_29"}')
    assert "0_999" not in pwa[0]
    assert "[WARN]" in capsys.readouterr().err
