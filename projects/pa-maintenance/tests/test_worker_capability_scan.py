"""Unit tests for worker_capability_scan — the daily worker-CLI drift watchdog.

Run: python -m unittest discover -s projects/pa-maintenance/tests

The acceptance block at the bottom replays the four real drifts that motivated
the script (scaffolded --yolo/--output-format on agy, an agy self-update, a new
effort level in --help, and the "claude has no --effort" claim that was wrong),
so a regression in classification fails here rather than in production.
"""
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import worker_capability_scan as wcs  # noqa: E402

NOW = datetime(2026, 7, 22, 12, 0, tzinfo=timezone.utc)

_SAVED_ROUTER_PATH: Path | None = None


def setUpModule():
    """Keep the whole file hermetic: scan() consults the shipped model-router
    metadata, which exists only in a full checkout. Point every test at a path
    that does not exist (the check then skips silently); tests that exercise
    the check override wcs.ROUTER_PROFILES_PATH themselves."""
    global _SAVED_ROUTER_PATH
    _SAVED_ROUTER_PATH = wcs.ROUTER_PROFILES_PATH
    wcs.ROUTER_PROFILES_PATH = (Path(tempfile.gettempdir())
                                / "definitely-not-a-real-profiles-shipped.ts")


def tearDownModule():
    wcs.ROUTER_PROFILES_PATH = _SAVED_ROUTER_PATH

# Trimmed but shape-faithful help text. Real `agy --help` (v1.1.5) has neither
# --yolo nor --output-format — that absence is the whole point of fixture 1.
AGY_HELP = """
Usage: agy [options] [command]

Options:
  -V, --version                  output the version number
  -m, --model <model>            Model for the current CLI session
      --effort <level>           Reasoning effort for the current CLI session (low, medium, high)
      --print-timeout <duration> Timeout for print mode
  -p, --print <prompt>           Run in print mode
      --dangerously-skip-permissions
                                 Skip all permission prompts
  -h, --help                     display help for command

Commands:
  models                         List available models
"""

CLAUDE_HELP = """
Usage: claude [options] [command] [prompt]

Options:
  -d, --debug [filter]                  Enable debug mode
  -p, --print                           Print response and exit
      --model <model>                   Model for the current session
      --effort <level>                  Effort level for the session (low, medium, high, xhigh, max)
      --append-system-prompt <prompt>   Append a system prompt to the default
                                        system prompt. See also
                                        --append-system-prompt[-file], --add-dir
      --exclude-dynamic-system-prompt-sections
                                        Exclude dynamic sections
      --dangerously-skip-permissions    Bypass all permission checks
      --output-format <format>          Output format
      --input-format <format>           Input format
      --verbose                         Override verbose mode
  -h, --help                            display help for command
"""

AGY_MODELS_OUTPUT = """
Available models:
  gemini-3.6-flash-high
  gemini-3.6-flash-low
  claude-sonnet-4-6
Use `agy --model <name>` to select one.
"""


def probe(help_text="", version=None, help_ok=None, values=None, errors=None,
          version_raw=""):
    return {
        "version": version,
        "versionRaw": version_raw or (version or ""),
        "help": help_text,
        "helpOk": bool(help_text) if help_ok is None else help_ok,
        "values": values or {},
        "errors": errors or [],
    }


def worker(name, command="X", args=None, tunables=None, check=None):
    w = {"name": name, "command": command, "args": args or []}
    if tunables:
        w["tunables"] = tunables
    if check:
        w["check"] = check
    return w


# ---------------------------------------------------------------------------
# parsing
# ---------------------------------------------------------------------------

class TestParseHelpFlags(unittest.TestCase):
    def test_long_and_short_flags_are_found(self):
        loose, strict = wcs.parse_help_flags(AGY_HELP)
        for f in ("--model", "--effort", "--print-timeout", "-p", "-m",
                  "--dangerously-skip-permissions"):
            self.assertIn(f, loose, f)
            self.assertIn(f, strict, f)

    def test_flags_the_cli_lacks_are_absent(self):
        loose, _ = wcs.parse_help_flags(AGY_HELP)
        self.assertNotIn("--yolo", loose)
        self.assertNotIn("--output-format", loose)

    def test_short_flag_is_not_extracted_from_a_long_one(self):
        loose, _ = wcs.parse_help_flags("  --model <m>\n")
        self.assertNotIn("-m", loose)

    def test_strict_ignores_prose_mentions_but_loose_keeps_them(self):
        text = "Options:\n  --real <x>   desc\n\nSee also --mentioned-in-prose.\n"
        loose, strict = wcs.parse_help_flags(text)
        self.assertIn("--mentioned-in-prose", loose)
        self.assertNotIn("--mentioned-in-prose", strict)


class TestBracketedFlagFamilies(unittest.TestCase):
    """The false-positive class caught on the first real run (2026-07-22)."""

    def test_optional_suffix_expands_to_both_members(self):
        got = wcs.expand_bracketed_flags("--append-system-prompt[-file], --add-dir")
        self.assertIn("--append-system-prompt", got)
        self.assertIn("--append-system-prompt-file", got)

    def test_no_prefix_family_expands_to_both_members(self):
        got = wcs.expand_bracketed_flags("  --[no-]cache   Toggle the cache")
        self.assertIn("--cache", got)
        self.assertIn("--no-cache", got)

    def test_documented_only_as_a_family_member_is_not_breaking(self):
        w = worker("claude", args=["--append-system-prompt-file", "bot.md"])
        findings, _ = wcs.diff_worker("claude", w, probe(CLAUDE_HELP), None)
        self.assertEqual([f for f in findings if f["severity"] == wcs.BREAKING], [])

    def test_bracket_suffix_without_its_own_hyphen_is_not_joined_with_one(self):
        """`--cache[d]` means `--cached` — the bracketed member carries no
        hyphen of its own, so joining must not insert one (unlike
        `--append-system-prompt[-file]`, where the bracket already has it)."""
        got = wcs.expand_bracketed_flags("  --cache[d]   Use a local cache")
        self.assertIn("--cache", got)
        self.assertIn("--cached", got)
        self.assertNotIn("--cache-d", got)


class TestParseVersion(unittest.TestCase):
    def test_version_is_extracted_from_a_decorated_line(self):
        self.assertEqual(wcs.parse_version("2.1.217 (Claude Code)"), "2.1.217")

    def test_bare_semver(self):
        self.assertEqual(wcs.parse_version("0.49.0"), "0.49.0")

    def test_prerelease_suffix_survives(self):
        self.assertEqual(wcs.parse_version("agy version 1.1.5-beta.2"), "1.1.5-beta.2")

    def test_no_version_is_none(self):
        self.assertIsNone(wcs.parse_version("command not found"))


class TestParseChoiceValues(unittest.TestCase):
    def test_comma_list_in_parentheses(self):
        self.assertEqual(wcs.parse_choice_values(CLAUDE_HELP, "--effort"),
                         ["low", "medium", "high", "xhigh", "max"])

    def test_pipe_list_in_angle_brackets(self):
        text = "  --effort <low|medium|high>   Reasoning effort\n"
        self.assertEqual(wcs.parse_choice_values(text, "--effort"),
                         ["low", "medium", "high"])

    def test_default_parenthetical_is_not_a_vocabulary(self):
        text = "  --effort <level>   Reasoning effort (default: medium)\n"
        self.assertEqual(wcs.parse_choice_values(text, "--effort"), [])

    def test_free_text_parenthetical_is_rejected(self):
        text = "  --model <m>   Model to use (see the docs, they change often)\n"
        self.assertEqual(wcs.parse_choice_values(text, "--model"), [])

    def test_absent_flag_yields_nothing(self):
        self.assertEqual(wcs.parse_choice_values(CLAUDE_HELP, "--nope"), [])


class TestParseModelNames(unittest.TestCase):
    def test_ids_are_kept_and_prose_dropped(self):
        self.assertEqual(wcs.parse_model_names(AGY_MODELS_OUTPUT),
                         ["gemini-3.6-flash-high", "gemini-3.6-flash-low",
                          "claude-sonnet-4-6"])

    def test_filter_gemini_only(self):
        self.assertEqual(wcs.parse_model_names(AGY_MODELS_OUTPUT, filter_kind="gemini"),
                         ["gemini-3.6-flash-high", "gemini-3.6-flash-low"])

    def test_filter_non_gemini_only(self):
        self.assertEqual(wcs.parse_model_names(AGY_MODELS_OUTPUT, filter_kind="non-gemini"),
                         ["claude-sonnet-4-6"])

    def test_empty_output_yields_nothing(self):
        self.assertEqual(wcs.parse_model_names(""), [])


class TestModelGeneration(unittest.TestCase):
    """model_generation() — the family+major key new-generation paging diffs on."""

    def test_known_shapes_reduce_to_family_and_major(self):
        self.assertEqual(wcs.model_generation("gemini-3.8-flash-high"), "gemini-3")
        self.assertEqual(wcs.model_generation("claude-sonnet-4-6"), "claude-sonnet-4")
        self.assertEqual(wcs.model_generation("gpt-oss-120b-medium"), "gpt-oss-120")
        self.assertEqual(wcs.model_generation("glm-5.3"), "glm-5")

    def test_alias_without_digits_is_none(self):
        for alias in ("fable", "opus", "sonnet", "haiku", "opusplan"):
            self.assertIsNone(wcs.model_generation(alias), alias)


class TestStaticValueDefaults(unittest.TestCase):
    def test_static_defaults_include_zclaude_claude_codex(self):
        self.assertIn("zclaude", wcs.STATIC_VALUE_DEFAULTS)
        self.assertIn("claude", wcs.STATIC_VALUE_DEFAULTS)
        self.assertIn("codex", wcs.STATIC_VALUE_DEFAULTS)
        self.assertIn("glm-5.3", wcs.STATIC_VALUE_DEFAULTS["zclaude"]["model"])
        self.assertIn("opusplan", wcs.STATIC_VALUE_DEFAULTS["claude"]["model"])
        self.assertIn("gpt-5.4", wcs.STATIC_VALUE_DEFAULTS["codex"]["model"])


# ---------------------------------------------------------------------------
# config reading
# ---------------------------------------------------------------------------

class TestDeclaredFlags(unittest.TestCase):
    def test_flags_come_from_args_and_from_tunable_templates(self):
        w = worker("agy", args=["--yolo", "-p", "{prompt}"], tunables={
            "model": {"args": ["--model", "{value}"]},
            "effort": {"args": ["--effort", "{value}"]},
        })
        got = wcs.declared_flags(w)
        self.assertEqual(got["--yolo"], ["args"])
        self.assertEqual(got["--model"], ["tunables.model.args"])
        self.assertEqual(got["--effort"], ["tunables.effort.args"])

    def test_template_placeholders_and_values_are_not_flags(self):
        w = worker("codex", args=["--color", "never", "-"], tunables={
            "effort": {"args": ["-c", "model_reasoning_effort={value}"]},
        })
        got = wcs.declared_flags(w)
        self.assertIn("-c", got)
        self.assertNotIn("never", got)
        self.assertNotIn("-", got)
        self.assertNotIn("model_reasoning_effort={value}", got)


class TestBaseArgv(unittest.TestCase):
    def test_leading_positionals_are_kept_so_subcommands_survive(self):
        w = worker("codex", command="node",
                   args=["codex.js", "exec", "--json", "-C", "D:/x"])
        self.assertEqual(wcs.base_argv(w), ["node", "codex.js", "exec"])

    def test_stops_at_the_first_flag(self):
        w = worker("gemini", command="gemini.cmd", args=["--yolo", "--output-format"])
        self.assertEqual(wcs.base_argv(w), ["gemini.cmd"])

    def test_stops_at_a_template_placeholder(self):
        w = worker("x", command="x.cmd", args=["{prompt}"])
        self.assertEqual(wcs.base_argv(w), ["x.cmd"])


class TestVersionArgv(unittest.TestCase):
    def test_check_is_used_when_it_asks_for_a_version(self):
        w = worker("codex", command="node", args=["codex.js", "exec"],
                   check="node codex.js --version")
        self.assertEqual(wcs.version_argv(w), ["node", "codex.js", "--version"])

    def test_presence_only_check_is_ignored(self):
        w = worker("gemini", command="gemini.cmd", args=["--yolo"],
                   check="where gemini.cmd")
        self.assertEqual(wcs.version_argv(w), ["gemini.cmd", "--version"])


# ---------------------------------------------------------------------------
# ACCEPTANCE — the four real drifts this script was built for
# ---------------------------------------------------------------------------

class TestAcceptanceHistoricalCases(unittest.TestCase):

    def test_case1_declared_flag_the_cli_lacks_is_breaking(self):
        """The scaffolded agy worker declared --yolo and --output-format; agy has
        NEITHER, so a fresh `pa init` produced a worker that could not run."""
        cfg = {"workers": [worker("agy", args=["--yolo", "--output-format", "stream-json"])]}
        findings, _ = wcs.scan(cfg, {"agy": probe(AGY_HELP, version="1.1.5")}, None, NOW)
        breaking = [f for f in findings if f["severity"] == wcs.BREAKING]
        self.assertEqual(sorted(f["kind"] for f in breaking),
                         ["missing-flag", "missing-flag"])
        joined = " ".join(f["message"] for f in breaking)
        self.assertIn("--yolo", joined)
        self.assertIn("--output-format", joined)

    def test_case1b_bogus_flag_in_a_tunable_template_is_breaking(self):
        cfg = {"workers": [worker("agy", tunables={
            "effort": {"args": ["--reasoning-effort", "{value}"]}})]}
        findings, _ = wcs.scan(cfg, {"agy": probe(AGY_HELP)}, None, NOW)
        self.assertEqual([f["kind"] for f in findings if f["severity"] == wcs.BREAKING],
                         ["missing-flag"])
        self.assertIn("tunables.effort.args", findings[0]["message"])

    def test_case2_version_change_is_info_not_breaking(self):
        """agy self-updated 1.0.13 -> 1.1.5 mid-session."""
        cfg = {"workers": [worker("agy", tunables={"model": {"args": ["--model", "{value}"]}})]}
        prev = {"workers": {"agy": {"version": "1.0.13", "flags": []}}}
        findings, cache = wcs.scan(cfg, {"agy": probe(AGY_HELP, version="1.1.5")}, prev, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "version-changed")])
        self.assertIn("1.0.13 -> 1.1.5", findings[0]["message"])
        self.assertEqual(cache["workers"]["agy"]["version"], "1.1.5")

    def test_case3_new_effort_value_in_help_is_info(self):
        """claude --help gained `max`; config still lists four levels."""
        cfg = {"workers": [worker("claude", tunables={"effort": {
            "args": ["--effort", "{value}"],
            "values": ["low", "medium", "high", "xhigh"]}})]}
        findings, _ = wcs.scan(
            cfg,
            {"claude": probe(CLAUDE_HELP, version="2.1.217",
                             values={"effort": ["low", "medium", "high", "xhigh", "max"]})},
            None, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "new-values")])
        self.assertIn("`max`", findings[0]["message"])

    def test_case4_effort_flag_that_does_exist_is_not_flagged(self):
        """The written brief claimed claude/zclaude have no --effort. They do —
        only reading --help caught it, and this asserts it stays caught."""
        cfg = {"workers": [worker("claude", tunables={"effort": {
            "args": ["--effort", "{value}"],
            "values": ["low", "medium", "high", "xhigh", "max"]}})]}
        findings, cache = wcs.scan(
            cfg,
            {"claude": probe(CLAUDE_HELP, version="2.1.217",
                             values={"effort": ["low", "medium", "high", "xhigh", "max"]})},
            None, NOW)
        self.assertEqual(findings, [])
        self.assertIn("--effort", cache["workers"]["claude"]["flags"])

    def test_consistent_config_produces_no_findings(self):
        cfg = {"workers": [worker(
            "agy", args=["--dangerously-skip-permissions", "--print-timeout", "65m",
                         "-p", "{prompt}"],
            tunables={"model": {"args": ["--model", "{value}"]},
                      "effort": {"args": ["--effort", "{value}"],
                                 "values": ["low", "medium", "high"]}})]}
        prev = {"workers": {"agy": {"version": "1.1.5",
                                    "flags": sorted(wcs.parse_help_flags(AGY_HELP)[1])}}}
        findings, _ = wcs.scan(
            cfg,
            {"agy": probe(AGY_HELP, version="1.1.5",
                          values={"effort": ["low", "medium", "high"]})},
            prev, NOW)
        self.assertEqual(findings, [])

    def test_no_findings_prints_the_no_output_sentinel(self):
        """Empty stdout from a skill declaring telegram_output is a HARD FAILURE
        (2026-07-21), which would fail this watchdog daily and eventually park
        it via the AI-098 backoff ladder."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.yaml"
            cfg_path.write_text("workers: []\n", encoding="utf-8")
            cache_path = Path(tmp) / "worker-capabilities.json"
            import io
            import contextlib
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = wcs.main(["--config", str(cfg_path), "--cache", str(cache_path),
                               "--no-send"])
            self.assertEqual(rc, 0)
            self.assertEqual(buf.getvalue().strip(), "NO_OUTPUT")


# ---------------------------------------------------------------------------
# classification edge cases
# ---------------------------------------------------------------------------

class TestClassification(unittest.TestCase):

    def test_unreadable_help_is_info_never_breaking(self):
        """A CLI that will not answer --help is a different problem from a CLI
        that lost a flag; conflating them would page on every transient hang."""
        cfg = {"workers": [worker("agy", args=["--yolo"])]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe("", help_ok=False, errors=["--help: timed out after 90s"])},
            None, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "probe-failed")])
        self.assertIn("timed out", findings[0]["message"])

    def test_first_run_records_a_baseline_silently(self):
        cfg = {"workers": [worker("agy", tunables={"model": {"args": ["--model", "{value}"]}})]}
        findings, cache = wcs.scan(cfg, {"agy": probe(AGY_HELP, version="1.1.5")}, None, NOW)
        self.assertEqual(findings, [])
        self.assertEqual(cache["workers"]["agy"]["version"], "1.1.5")

    def test_new_flag_appearing_is_info(self):
        cfg = {"workers": [worker("agy")]}
        prev = {"workers": {"agy": {"version": "1.1.5", "flags": ["--model"]}}}
        findings, _ = wcs.scan(cfg, {"agy": probe(AGY_HELP, version="1.1.5")}, prev, NOW)
        kinds = [f["kind"] for f in findings]
        self.assertEqual(kinds, ["new-flags"])
        self.assertEqual(findings[0]["severity"], wcs.INFO)
        self.assertIn("--effort", findings[0]["message"])

    def test_undeclared_value_list_is_never_reported(self):
        """`values:` absent means deliberately undeclared (model names move
        faster than config), so new-values/stale-values need a declared list.
        Since 2026-10-17 a first-ever `model` observation records an INFO
        baseline (never a page) so future new generations can be diffed."""
        cfg = {"workers": [worker("agy", tunables={"model": {"args": ["--model", "{value}"]}})]}
        findings, cache = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.6-flash-high"]})}, None, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "first-values-baseline")])
        self.assertEqual(cache["workers"]["agy"]["values"]["model"],
                         ["gemini-3.6-flash-high"])

    def test_disappeared_declared_value_is_info_only(self):
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"],
            "values": ["gemini-3.5-flash-high", "gemini-3.6-flash-high"]}})]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.6-flash-high"]})}, None, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "stale-values")])
        self.assertIn("nothing is auto-removed", findings[0]["message"])

    def test_workers_dropped_from_config_keep_their_last_observation(self):
        prev = {"workers": {"gone": {"version": "9.9.9", "flags": []}}}
        _findings, cache = wcs.scan({"workers": []}, {}, prev, NOW)
        self.assertEqual(cache["workers"]["gone"]["version"], "9.9.9")


class TestCacheMergeInvariant(unittest.TestCase):
    """The cache is ADDITIVE, never a wholesale overwrite (module docstring
    invariant #2). A single transient probe failure must never wipe a
    worker's previously-known flags or values — this is the most important
    class of test in this file: get it wrong and one `--help` timeout silently
    disables every setting the user depends on for that worker."""

    def test_transient_helpOk_false_preserves_previous_flags_and_values(self):
        """Reproduces the exact defect: seed a cache with real flags/values,
        replay a probe with helpOk=False (a `--help` timeout), assert the
        cache entry for that worker is UNCHANGED from the seed rather than
        emptied to [] / {}."""
        seed_flags = sorted(wcs.parse_help_flags(AGY_HELP)[1])
        seed_values = {"model": ["gemini-3.6-flash-high", "gemini-3.6-flash-low"]}
        cfg = {"workers": [worker("agy", tunables={
            "model": {"args": ["--model", "{value}"]}})]}
        prev = {"workers": {"agy": {"version": "1.1.5", "flags": seed_flags,
                                    "values": seed_values}}}
        findings, cache = wcs.scan(
            cfg,
            {"agy": probe("", help_ok=False, errors=["--help: timed out after 90s"])},
            prev, NOW)
        self.assertEqual(cache["workers"]["agy"]["flags"], seed_flags)
        self.assertEqual(cache["workers"]["agy"]["values"], seed_values)
        # It's still reported as INFO probe-failed, not silently swallowed —
        # merging the cache is not the same as pretending the probe succeeded.
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "probe-failed")])

    def test_values_merge_only_backfills_the_setting_this_run_missed(self):
        """One setting's discovery is present (`model`), another's is
        transiently missing (`effort`) — only the missing one should fall
        back to the previous cache value; the discovered one must reflect
        THIS run, not be blocked by the merge."""
        cfg = {"workers": [worker("agy", tunables={
            "model": {"args": ["--model", "{value}"]},
            "effort": {"args": ["--effort", "{value}"]},
        })]}
        prev = {"workers": {"agy": {
            "version": "1.1.5",
            "flags": sorted(wcs.parse_help_flags(AGY_HELP)[1]),
            "values": {"model": ["gemini-3.5-flash-high"],
                       "effort": ["low", "medium"]},
        }}}
        findings, cache = wcs.scan(
            cfg,
            {"agy": probe(AGY_HELP, version="1.1.5",
                          values={"model": ["gemini-3.6-flash-high"]})},
            prev, NOW)
        self.assertEqual(cache["workers"]["agy"]["values"]["model"],
                         ["gemini-3.6-flash-high"])
        self.assertEqual(cache["workers"]["agy"]["values"]["effort"],
                         ["low", "medium"])

    def test_first_probe_ever_has_nothing_to_merge_from(self):
        """No prev entry at all (first run) — helpOk=False must not crash on
        a missing cache, and simply records no flags/values yet."""
        cfg = {"workers": [worker("agy")]}
        findings, cache = wcs.scan(
            cfg, {"agy": probe("", help_ok=False, errors=["--help: timed out after 90s"])},
            None, NOW)
        self.assertEqual(cache["workers"]["agy"]["flags"], [])
        self.assertEqual(cache["workers"]["agy"]["values"], {})
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "probe-failed")])


class TestRecommendedAction(unittest.TestCase):
    """A worker/model capability change (CLI version bump, a retired model, a
    new Gemini flash version) must carry a concrete, approvable recommended
    action in its own finding message — not just a fact the reader is left to
    conclude 'no action needed' about (operator pushback 2026-09-01 and again
    2026-09-04 after exactly this shape of report)."""

    def test_version_changed_carries_a_recommended_action(self):
        cfg = {"workers": [worker("agy", tunables={"model": {"args": ["--model", "{value}"]}})]}
        prev = {"workers": {"agy": {"version": "1.0.13", "flags": []}}}
        findings, _ = wcs.scan(cfg, {"agy": probe(AGY_HELP, version="1.1.5")}, prev, NOW)
        self.assertEqual([f["kind"] for f in findings], ["version-changed"])
        self.assertIn("Recommended action", findings[0]["message"])

    def test_new_model_value_carries_a_recommended_action(self):
        """A new Gemini flash version appearing in `agy models` is a new-values
        finding — it must say what to do, not just that it happened."""
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"],
            "values": ["gemini-3.6-flash-high"]}})]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.6-flash-high",
                                                  "gemini-3.7-flash-high"]})}, None, NOW)
        self.assertEqual([f["kind"] for f in findings], ["new-values"])
        self.assertIn("Recommended action", findings[0]["message"])
        self.assertIn("config.yaml", findings[0]["message"])

    def test_retired_model_value_carries_a_recommended_action(self):
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"],
            "values": ["gemini-3.5-flash-high", "gemini-3.6-flash-high"]}})]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.6-flash-high"]})}, None, NOW)
        self.assertEqual([f["kind"] for f in findings], ["stale-values"])
        self.assertIn("Recommended action", findings[0]["message"])
        self.assertIn("nothing is auto-removed", findings[0]["message"])


# ---------------------------------------------------------------------------
# new model generations page; router-profile coverage is INFO
# ---------------------------------------------------------------------------

class TestNewModelGeneration(unittest.TestCase):
    """A model generation (family + major) never seen before for a worker is a
    PAGE; a new minor inside a known generation stays INFO new-values."""

    def test_new_generation_pages_breaking(self):
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"],
            "values": ["gemini-3.8-flash-high"]}})]}
        prev = {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                    "values": {"model": ["gemini-3.8-flash-high"]}}}}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.8-flash-high",
                                                  "gemini-4-flash-high"]})},
            prev, NOW)
        breaking = [f for f in findings if f["severity"] == wcs.BREAKING]
        self.assertEqual([f["kind"] for f in breaking], ["new-model-generation"])
        self.assertIn("gemini-4-flash-high", breaking[0]["message"])
        self.assertIn("agy", breaking[0]["message"])
        self.assertIn("profiles-shipped.ts", breaking[0]["message"])
        # the pre-existing INFO new-values finding is kept as-is
        self.assertIn((wcs.INFO, "new-values"),
                      [(f["severity"], f["kind"]) for f in findings])

    def test_same_generation_new_minor_is_info_only(self):
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"],
            "values": ["gemini-3.7-flash-high"]}})]}
        prev = {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                    "values": {"model": ["gemini-3.7-flash-high"]}}}}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.7-flash-high",
                                                  "gemini-3.8-flash-high"]})},
            prev, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "new-values")])

    def test_first_observation_is_info_baseline_never_breaking(self):
        """prev has no values for the setting: the baseline is established this
        run, and nothing may page on the very first observation."""
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"]}})]}
        prev = {"workers": {"agy": {"version": "1.1.5", "flags": []}}}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.8-flash-high"]})},
            prev, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "first-values-baseline")])
        self.assertIn("baseline", findings[0]["message"])

    def test_alias_only_new_id_never_triggers_generation_page(self):
        """`fable` carries no digit component — it belongs to no generation and
        must not page, whatever the baseline looks like."""
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"],
            "values": ["gemini-3.8-flash-high"]}})]}
        prev = {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                    "values": {"model": ["gemini-3.8-flash-high"]}}}}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": ["gemini-3.8-flash-high", "fable"]})},
            prev, NOW)
        self.assertNotIn("new-model-generation", [f["kind"] for f in findings])
        self.assertEqual([f for f in findings if f["severity"] == wcs.BREAKING], [])


class TestRouterProfileMissing(unittest.TestCase):
    """Observed model ids absent from the shipped routing metadata are one
    aggregated INFO finding per worker — never a page, never per-id."""

    FIXTURE = ("export const shippedProfiles = {\n"
               "  'gemini-3.8-flash-high': {maxInput: 1_000_000},\n"
               "  'claude-sonnet-4-6': {maxInput: 200_000},\n"
               "  'opusplan': 'claude-opus-4-6-thinking',\n"
               "  // aliases count too\n"
               "  'fable': 'claude-opus-4-6-thinking',\n"
               "}\n")

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fixture = Path(tmp.name) / "profiles-shipped.ts"
        self.fixture.write_text(self.FIXTURE, encoding="utf-8")
        saved = wcs.ROUTER_PROFILES_PATH
        self.addCleanup(setattr, wcs, "ROUTER_PROFILES_PATH", saved)
        wcs.ROUTER_PROFILES_PATH = self.fixture

    def _scan_agy(self, models, prev):
        cfg = {"workers": [worker("agy", tunables={"model": {
            "args": ["--model", "{value}"]}})]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5",
                               values={"model": models})},
            prev, NOW)
        return findings

    def test_missing_id_yields_one_aggregated_info_finding(self):
        findings = self._scan_agy(
            ["gemini-3.8-flash-high", "gemini-9-ultra-doom"],
            {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                 "values": {"model": ["gemini-3.8-flash-high"]}}}})
        missing = [f for f in findings if f["kind"] == "router-profile-missing"]
        self.assertEqual(len(missing), 1)
        self.assertEqual(missing[0]["severity"], wcs.INFO)
        self.assertIn("`gemini-9-ultra-doom`", missing[0]["message"])
        self.assertNotIn("gemini-3.8-flash-high", missing[0]["message"])
        self.assertIn("shipped routing metadata", missing[0]["message"])

    def test_ids_present_as_keys_or_aliases_are_not_missing(self):
        findings = self._scan_agy(
            ["gemini-3.8-flash-high", "fable"],
            {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                 "values": {"model": ["gemini-3.8-flash-high"]}}}})
        self.assertEqual([f for f in findings
                          if f["kind"] == "router-profile-missing"], [])

    def test_membership_is_quoted_token_not_bare_substring(self):
        """A shipped token that merely CONTAINS an id ('opusplan' contains
        'opus'; 'claude-sonnet-4-6' contains 'sonnet') must not mask it:
        membership is a quoted-token search, so the unshipped id is still
        reported missing. A bare-substring check would call both ids present
        and emit no finding — this test fails against exactly that mutant."""
        findings = self._scan_agy(
            ["claude-sonnet-4-6", "opus", "sonnet"],
            {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                 "values": {"model": ["claude-sonnet-4-6"]}}}})
        missing = [f for f in findings if f["kind"] == "router-profile-missing"]
        self.assertEqual(len(missing), 1)
        self.assertEqual(missing[0]["severity"], wcs.INFO)
        self.assertIn("`opus`", missing[0]["message"])
        self.assertIn("`sonnet`", missing[0]["message"])
        # the genuinely shipped ids must be absent from the missing list
        self.assertNotIn("claude-sonnet-4-6", missing[0]["message"])
        self.assertNotIn("opusplan", missing[0]["message"])

    def test_missing_profiles_file_skips_silently(self):
        wcs.ROUTER_PROFILES_PATH = Path(tempfile.gettempdir()) / "no-such-profiles.ts"
        findings = self._scan_agy(
            ["gemini-9-ultra-doom"],
            {"workers": {"agy": {"version": "1.1.5", "flags": [],
                                 "values": {"model": ["gemini-3.8-flash-high"]}}}})
        self.assertNotIn("router-profile-missing", [f["kind"] for f in findings])


class TestRenderReport(unittest.TestCase):
    def test_breaking_section_says_nothing_was_auto_removed(self):
        text = wcs.render_report([wcs.finding(wcs.BREAKING, "agy", "missing-flag", "x")])
        self.assertIn("BREAKING", text)
        self.assertIn("never deleted automatically", text)

    def test_info_only_report_has_no_breaking_banner(self):
        text = wcs.render_report([wcs.finding(wcs.INFO, "agy", "version-changed", "x")])
        self.assertNotIn("BREAKING", text)
        self.assertIn("INFO", text)

    def test_report_is_capped(self):
        many = [wcs.finding(wcs.INFO, "w", "k", "m" * 200) for _ in range(200)]
        self.assertLessEqual(len(wcs.render_report(many)), wcs.MAX_REPORT_CHARS)


# ---------------------------------------------------------------------------
# cache + safety invariants
# ---------------------------------------------------------------------------

class TestCache(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "worker-capabilities.json"
            wcs.save_cache(p, {"updatedAt": "t", "workers": {"a": {"version": "1"}}})
            self.assertEqual(wcs.load_cache(p)["workers"]["a"]["version"], "1")

    def test_corrupt_cache_is_treated_as_first_run_not_a_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "worker-capabilities.json"
            p.write_text("{not json", encoding="utf-8")
            self.assertIsNone(wcs.load_cache(p))

    def test_wrong_shape_cache_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "worker-capabilities.json"
            p.write_text(json.dumps({"workers": []}), encoding="utf-8")
            self.assertIsNone(wcs.load_cache(p))

    def test_missing_cache_is_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(wcs.load_cache(Path(tmp) / "nope.json"))


class TestConfigIsNeverWritten(unittest.TestCase):
    def test_a_full_run_leaves_config_yaml_byte_identical(self):
        """config.yaml is hand-maintained human intent. A cron job that rewrites
        it is how intent gets lost — this asserts the script only ever reads."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.yaml"
            original = ("workers:\n"
                        "  - name: fake\n"
                        "    command: definitely-not-a-real-binary-xyz\n"
                        "    args: [--yolo]\n")
            cfg_path.write_text(original, encoding="utf-8")
            cache_path = Path(tmp) / "worker-capabilities.json"
            import io
            import contextlib
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
                rc = wcs.main(["--config", str(cfg_path), "--cache", str(cache_path),
                               "--no-send", "--timeout", "5"])
            self.assertEqual(rc, 0)
            self.assertEqual(cfg_path.read_text(encoding="utf-8"), original)
            # A binary that does not exist cannot be verified, so: INFO, no page.
            self.assertIn("could not be read", buf.getvalue())
            self.assertNotIn("BREAKING", buf.getvalue())
            self.assertTrue(cache_path.exists())


class TestSubprocessSafety(unittest.TestCase):
    def test_run_capture_forces_utf8_replace(self):
        """Windows otherwise decodes with cp1252 and one emoji or box-drawing
        byte raises mid-read — the 2026-07-12 silent-empty-scan regression."""
        r = wcs.run_capture(
            [sys.executable, "-c",
             "import sys; sys.stdout.buffer.write('box ─ emoji ⚠️\\n'.encode('utf-8'))"],
            timeout=30)
        self.assertTrue(r["ok"])
        self.assertIn("⚠", r["out"])

    def test_run_capture_times_out_without_raising(self):
        r = wcs.run_capture([sys.executable, "-c", "import time; time.sleep(30)"], timeout=2)
        self.assertFalse(r["ok"])
        self.assertTrue(r["timedOut"])
        self.assertIn("timed out", r["err"])

    def test_missing_binary_is_a_soft_failure(self):
        r = wcs.run_capture(["definitely-not-a-real-binary-xyz"], timeout=5)
        self.assertFalse(r["ok"])
        self.assertFalse(r["timedOut"])

    def test_shim_argv_goes_through_cmd_on_windows(self):
        import os
        got = wcs.resolve_argv(["C:/example-shim/agy.cmd", "--help"])
        if os.name == "nt":
            self.assertEqual(got[:2], ["cmd", "/c"])
        else:
            self.assertEqual(got[0], "C:/example-shim/agy.cmd")

    def test_powershell_quoting_escapes_single_quotes(self):
        argv = wcs.powershell_argv("C:/it's/agy.cmd", ["models"])
        if argv:  # None only when neither pwsh nor powershell is installed
            self.assertIn("'C:/it''s/agy.cmd'", argv[-1])
            self.assertIn("'models'", argv[-1])


class TestPaging(unittest.TestCase):
    def test_page_alerts_goes_through_the_pa_notify_card_door(self):
        import shutil
        import subprocess
        import unittest.mock
        calls = []

        def fake_run(argv, **kwargs):
            calls.append(list(argv))
            return subprocess.CompletedProcess(argv, 0)

        with unittest.mock.patch(
            "shutil.which", side_effect=lambda name: "pa" if name == "pa" else None
        ), unittest.mock.patch("subprocess.run", side_effect=fake_run):
            wcs.page_alerts("REPORT BODY")

        self.assertEqual(len(calls), 1)
        argv = calls[0]
        self.assertEqual(argv[0], "pa")
        self.assertIn("notify", argv)
        self.assertIn("--subject", argv)
        self.assertIn("--body", argv)
        self.assertIn("REPORT BODY", argv)

    def test_page_alerts_without_a_pa_cli_is_a_loud_skip_not_a_crash(self):
        import shutil
        import subprocess
        import unittest.mock

        with unittest.mock.patch("shutil.which", return_value=None), \
             unittest.mock.patch(
                 "subprocess.run",
                 side_effect=AssertionError("page must not run without a pa CLI")):
            wcs.page_alerts("REPORT BODY")  # must return quietly


# ---------------------------------------------------------------------------
# worker-down detection (AI-153)
# ---------------------------------------------------------------------------

class TestWorkerDownDetection(unittest.TestCase):
    """AI-153: Detect when a worker binary is completely gone."""

    def test_both_probes_failed_with_spawn_failure_marker_is_breaking(self):
        """When both --version and --help fail AND error text contains spawn-failure
        markers (e.g., "cannot be resolved"), emit BREAKING worker-down."""
        cfg = {"workers": [worker("agy", args=["--yolo"])]}
        errors = [
            "--version: The name of the file cannot be resolved by the system.",
            "--help: The system cannot find the file specified."
        ]
        findings, _ = wcs.scan(
            cfg, {"agy": probe("", help_ok=False, errors=errors)}, None, NOW)
        breaking = [f for f in findings if f["severity"] == wcs.BREAKING]
        self.assertEqual(len(breaking), 1)
        self.assertEqual(breaking[0]["kind"], "worker-down")
        self.assertIn("Worker binary cannot be executed", breaking[0]["message"])
        self.assertIn("self-junction", breaking[0]["message"])
        self.assertIn("agy-restore", breaking[0]["message"])

    def test_timeout_without_spawn_marker_is_info_not_breaking(self):
        """A mere TIMEOUT without spawn-failure markers must stay INFO probe-failed.
        Do NOT regress the 'transient hang must not page' rule."""
        cfg = {"workers": [worker("agy")]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe("", help_ok=False,
                              errors=["--help: timed out after 90s"])},
            None, NOW)
        self.assertEqual([(f["severity"], f["kind"]) for f in findings],
                         [(wcs.INFO, "probe-failed")])
        self.assertNotIn("worker-down", [f["kind"] for f in findings])

    def test_version_ok_help_ok_produces_no_worker_down_finding(self):
        """When both probes succeed, there is no worker-down finding."""
        cfg = {"workers": [worker("agy", args=["--model"])]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, version="1.1.5", help_ok=True)}, None, NOW)
        self.assertNotIn("worker-down", [f["kind"] for f in findings])

    def test_only_version_failed_is_not_worker_down(self):
        """When only --version fails but --help succeeds, not a worker-down case."""
        cfg = {"workers": [worker("agy")]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe(AGY_HELP, help_ok=True,
                              errors=["--version: cannot be resolved"])},
            None, NOW)
        self.assertNotIn("worker-down", [f["kind"] for f in findings])

    def test_only_help_failed_is_not_worker_down(self):
        """When only --help fails but --version succeeds, not a worker-down case."""
        cfg = {"workers": [worker("agy")]}
        findings, _ = wcs.scan(
            cfg, {"agy": probe("", help_ok=False, version="1.1.5",
                              errors=["--help: file cannot be found"])},
            None, NOW)
        self.assertNotIn("worker-down", [f["kind"] for f in findings])

    def test_guard_banner_as_help_is_worker_down_not_missing_flags(self):
        """2026-08-15 live miss (found with the binary genuinely deleted): the
        shim's loud guard prints its missing-binary banner to stdout and exits
        1, so run_capture records ok:True and the banner becomes the "help"
        text with helpOk=True. That shape must classify as worker-down — and
        must NOT emit bogus missing-flag BREAKING findings derived from the
        banner, nor wipe the cached flags."""
        cfg = {"workers": [worker("agy", args=["--dangerously-skip-permissions", "--model"])]}
        banner = (
            "ERROR: agy.exe not found at C:\\Users\\you\\AppData\\Local\\agy\\bin\\agy.exe\r\n"
            "Known causes (2026-08-13/14, see the 2026-08-14 agy-restore record):\r\n"
            "  1. A self-junction at that path (\"file cannot be resolved\" errors) —\r\n"
            "  2. Failed auto-update emptied the dir — reinstall the official way:\r\n"
        )
        prev = {"workers": {"agy": {"version": "1.1.13", "flags": ["--model"], "helpOk": True}}}
        findings, cache = wcs.scan(
            cfg, {"agy": probe(banner, help_ok=True, version=None)}, prev, NOW)
        breaking = [f for f in findings if f["severity"] == wcs.BREAKING]
        self.assertEqual(len(breaking), 1, [f["kind"] for f in findings])
        self.assertEqual(breaking[0]["kind"], "worker-down")
        self.assertNotIn("missing-flag", [f["kind"] for f in findings])
        self.assertEqual(cache["workers"]["agy"]["flags"], ["--model"],
                         "cached flags must carry forward, not be wiped by the banner")

    def test_real_help_containing_marker_phrase_is_not_worker_down(self):
        """Anti-false-positive for the banner path: a REAL help text that merely
        mentions a marker-like phrase but yields flags and a version is a live
        worker, not a down one."""
        cfg = {"workers": [worker("agy", args=["--model"])]}
        help_text = AGY_HELP + "\n  --model   Model (error if file cannot be found in config)\n"
        findings, _ = wcs.scan(
            cfg, {"agy": probe(help_text, help_ok=True, version="1.1.13")}, None, NOW)
        self.assertNotIn("worker-down", [f["kind"] for f in findings])


# ---------------------------------------------------------------------------
# shim integrity hash (AI-154)
# ---------------------------------------------------------------------------

class TestShimIntegrity(unittest.TestCase):
    """AI-154: Detect shim file drift via SHA-256 baseline."""

    def test_no_finding_when_baseline_matches(self):
        """When current hashes match baseline, no finding is emitted."""
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp) / "shim"
            shim_dir.mkdir()
            (shim_dir / "agy.cmd").write_text("v1", encoding="utf-8")
            (shim_dir / "gemini.cmd").write_text("v1", encoding="utf-8")

            baseline_path = Path(tmp) / "baseline.json"
            # Pre-seed baseline with matching hashes
            hashes = wcs.compute_shim_hashes(shim_dir)
            wcs.save_shim_baseline(baseline_path, hashes)

            finding = wcs.check_shim_integrity(shim_dir, baseline_path, update_baseline=False)
            self.assertIsNone(finding)

    def test_hash_changed_emits_breaking_shim_drift(self):
        """When a file's hash differs from baseline, emit BREAKING shim-drift."""
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp) / "shim"
            shim_dir.mkdir()
            (shim_dir / "agy.cmd").write_text("original", encoding="utf-8")

            baseline_path = Path(tmp) / "baseline.json"
            # Save baseline with original hash
            wcs.save_shim_baseline(baseline_path, wcs.compute_shim_hashes(shim_dir))

            # Mutate the file
            (shim_dir / "agy.cmd").write_text("mutated!", encoding="utf-8")

            finding = wcs.check_shim_integrity(shim_dir, baseline_path, update_baseline=False)
            self.assertIsNotNone(finding)
            self.assertEqual(finding["severity"], wcs.BREAKING)
            self.assertEqual(finding["kind"], "shim-drift")
            self.assertIn("agy.cmd", finding["message"])
            self.assertIn("update-shim-baseline", finding["message"])
            self.assertIn("agy-restore", finding["message"])

    def test_file_vanished_emits_breaking_shim_drift(self):
        """When a file in baseline is missing, emit BREAKING shim-drift."""
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp) / "shim"
            shim_dir.mkdir()
            (shim_dir / "agy.cmd").write_text("content", encoding="utf-8")

            baseline_path = Path(tmp) / "baseline.json"
            wcs.save_shim_baseline(baseline_path, wcs.compute_shim_hashes(shim_dir))

            # Delete the file
            (shim_dir / "agy.cmd").unlink()

            finding = wcs.check_shim_integrity(shim_dir, baseline_path, update_baseline=False)
            self.assertIsNotNone(finding)
            self.assertEqual(finding["severity"], wcs.BREAKING)
            self.assertEqual(finding["kind"], "shim-drift")
            self.assertIn("vanished", finding["message"].lower())

    def test_update_baseline_rewrites_and_clears_finding(self):
        """--update-shim-baseline rewrites baseline and returns no finding."""
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp) / "shim"
            shim_dir.mkdir()
            (shim_dir / "agy.cmd").write_text("new content", encoding="utf-8")

            baseline_path = Path(tmp) / "baseline.json"
            # Baseline has old hash
            baseline_path.write_text('{"files": {"agy.cmd": "oldhash"}}', encoding="utf-8")

            finding = wcs.check_shim_integrity(shim_dir, baseline_path, update_baseline=True)
            self.assertIsNone(finding)

            # Baseline was rewritten with new hash
            new_baseline = wcs.load_shim_baseline(baseline_path)
            self.assertIsNotNone(new_baseline)
            self.assertNotEqual(new_baseline.get("agy.cmd"), "oldhash")

    def test_first_run_creates_baseline_no_finding(self):
        """When no baseline exists, it is created and no finding is emitted."""
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp) / "shim"
            shim_dir.mkdir()
            (shim_dir / "agy.cmd").write_text("content", encoding="utf-8")

            baseline_path = Path(tmp) / "baseline.json"
            finding = wcs.check_shim_integrity(shim_dir, baseline_path, update_baseline=False)

            self.assertIsNone(finding)
            self.assertTrue(baseline_path.exists())

            baseline = wcs.load_shim_baseline(baseline_path)
            self.assertIsNotNone(baseline)
            self.assertIn("agy.cmd", baseline)

    def test_missing_shim_dir_is_silent_no_finding(self):
        """When shim directory does not exist, silently skip (no finding)."""
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp) / "nonexistent_shim"
            baseline_path = Path(tmp) / "baseline.json"

            finding = wcs.check_shim_integrity(shim_dir, baseline_path, update_baseline=False)
            self.assertIsNone(finding)


class CatalogModelValuesTest(unittest.TestCase):
    """catalog_model_values — catalogue-first live lineup, fail-open to []
    (operator directive 2026-12-04). Hermetic temp dirs only."""

    def test_live_lineup_from_temp_catalog(self):
        """A temp model-catalog.json yields the worker's live list verbatim."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp) / "model-catalog.json"
            tmp_path.write_text(json.dumps({
                "version": 1,
                "generatedAt": "...",
                "workers": {"zclaude": {"live": ["glm-9.9"]}},
                "deprecated": {},
            }), encoding="utf-8")
            self.assertEqual(wcs.catalog_model_values("zclaude", path=tmp_path), ["glm-9.9"])

    def test_missing_catalog_returns_empty(self):
        """A missing catalogue file returns [], never raises."""
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(
                wcs.catalog_model_values("zclaude", path=Path(tmp) / "definitely-not-there.json"),
                [])

    def test_corrupt_catalog_returns_empty(self):
        """An unparseable catalogue file returns [], never raises."""
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "model-catalog.json"
            bad.write_text("{not json", encoding="utf-8")
            self.assertEqual(wcs.catalog_model_values("zclaude", path=bad), [])

    def test_unknown_worker_returns_empty(self):
        """A worker the catalogue does not cover returns []."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp) / "model-catalog.json"
            tmp_path.write_text(json.dumps({
                "version": 1,
                "generatedAt": "...",
                "workers": {"zclaude": {"live": ["glm-9.9"]}},
                "deprecated": {},
            }), encoding="utf-8")
            self.assertEqual(wcs.catalog_model_values("unknown-worker", path=tmp_path), [])


if __name__ == "__main__":
    unittest.main()
