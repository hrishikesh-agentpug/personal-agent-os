#!/usr/bin/env python3
"""Automatic fixer for rate-limit classifier gaps (operator directive
2026-09-13: "make the fix automatic"; extended 2026-12-09).

Launched detached by rate_limit_digest.py (`launch_fixer`) with one request
file per gap signature; `main_cli` (`fix <request.json> ...`) routes each:

  * Template route - a `time-hint-unparsed` specimen that fits a generative
    SHAPE_LIBRARY shape goes to `heal_cluster`:
      1. Pre-parse probe: the specimen is run through the repo's OWN compiled
         parser (pa/dist via `node -e require(...)`). If it already
         classifies as a stated window, nothing is generated.
      2. Generative shapes: insert the template's parser case into
         rate-limits-claude.ts's extractMinutesFromText (anchored string
         surgery, refused when the target file carries an uncommitted diff)
         and append a fixture test with the verbatim specimen to
         pa/tests/rate-limits-auto-healed.test.ts (append-only).
      3. Build + scoped test through the repo's own gates. Green -> pathspec
         commit. Red -> both edits reverted.
  * Code-fixer route - anything else goes through
    pa/dist/src/lib/rate-limit-autofix.js to the existing autonomous code-fixer
    (`attemptCodeFix`) with a generated brief.

Either route writes `<request>.outcome.json` beside the request; the digest's
next run replays the specimen to decide whether the fix worked.

All string surgery targets are files this script owns at heal time; it
refuses to run when either target file is dirty with someone else's work.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

REPO_ROOT = Path(__file__).resolve().parents[3]
PARSER_TS = REPO_ROOT / "pa" / "src" / "rate-limits-claude.ts"
FIXTURE_TS = REPO_ROOT / "pa" / "tests" / "rate-limits-auto-healed.test.ts"
PARSER_DIST = REPO_ROOT / "pa" / "dist" / "src" / "rate-limits-claude.js"

FIXTURE_HEADER = """import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyClaudeText } from '../src/rate-limits-claude.js';

// AUTO-GENERATED parser fixtures — projects/pa-maintenance/scripts/
// rate_limit_parser_heal.py appends one it() per self-healed phrasing, with
// the verbatim provider specimen. Hand-edit the parser, never this file.
describe('auto-healed parser phrasings', () => {
"""

# Ordered; first candidate match wins. `covered` shapes are already
# implemented in extractMinutesFromText — they stay in the library so the
# pre-parse probe + shape name can classify a cluster as consumed (and so a
# future refactor that drops a case can be re-healed), but their generator is
# never run while the probe shows the specimen parsing.
# ts_case blocks use {SPECIMEN_ESC} / {MINUTES} placeholders in the fixture,
# and are inserted verbatim into extractMinutesFromText before its final
# `return null;`.
SHAPE_LIBRARY = (
    {
        "name": "resets-<Month> <d>, <h>:<mm><ampm> (<tz>)",
        "candidate": re.compile(r"resets\s+[A-Z][a-z]{2}\w*\s+\d{1,2},\s*\d{1,2}:\d{2}\s*(am|pm)", re.I),
        "covered": True,
        "ts_case": None,
        "static_minutes": False,
    },
    {
        "name": "resets-<h>:<mm><ampm>",
        "candidate": re.compile(r"resets\s+\d{1,2}:\d{2}\s*(am|pm)", re.I),
        "covered": True,
        "ts_case": None,
        "static_minutes": False,
    },
    {
        "name": "relative-duration-<n> <unit>s",
        "candidate": re.compile(r"\b(?:in|after|for)\s+(\d+)\s+(minute|hour|day)s?\b", re.I),
        "covered": False,
        "static_minutes": True,
        "ts_case": (
            "\n"
            "  // 5. Relative duration (\"try again in 35 minutes\") — auto-healed\n"
            "  // from a retrospective specimen (operator directive 2026-09-13:\n"
            "  // make the parser fix automatic). Inserted before the final null:\n"
            "  // every earlier stated-form case keeps priority.\n"
            "  const relDurationMatch = text.match(/\\b(?:in|after|for)\\s+(\\d+)\\s+(minute|hour|day)s?\\b/i);\n"
            "  if (relDurationMatch) {\n"
            "    const relN = parseInt(relDurationMatch[1], 10);\n"
            "    const relUnit = relDurationMatch[2].toLowerCase();\n"
            "    const relMinutes = relUnit === 'hour' ? relN * 60 : relUnit === 'day' ? relN * 1440 : relN;\n"
            "    return {\n"
            "      minutes: relMinutes,\n"
            "      source: 'claude-text',\n"
            "      resetsAtIST: formatIST(new Date(Date.now() + relMinutes * 60000)),\n"
            "    };\n"
            "  }\n"
        ),
    },
)

INSERT_ANCHOR_RE = re.compile(r"\r?\n  return null;\r?\n\}")
FUNCTION_MARKER = "function extractMinutesFromText("


def specimen_ref(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]


def classify_shape(raw: str) -> str | None:
    for shape in SHAPE_LIBRARY:
        if shape["candidate"].search(raw or ""):
            return shape["name"]
    return None


def _read_preserved(path: Path) -> str:
    # newline='' keeps the file's own CRLF/LF endings in memory — the repo is
    # mixed-EOL and a whole-file rewrite must not convert them (2026-09-10
    # lesson: python text-mode rewrites silently flip CRLF to LF).
    with open(path, "r", encoding="utf-8", newline="") as f:
        return f.read()


def _write_preserved(path: Path, text: str) -> None:
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def _to_file_eol(text: str, sample: str) -> str:
    """Match the sample file's dominant line ending so inserted lines blend in."""
    if "\r\n" in sample:
        return text.replace("\r\n", "\n").replace("\n", "\r\n")
    return text.replace("\r\n", "\n")


def probe_parses(specimen: str, runner=None) -> bool:
    """True when the repo's compiled parser already reads the specimen as a
    stated window. Runner injection is for tests; production runs node."""
    if runner is None:
        def runner(cmd, **kw):
            return subprocess.run(cmd, capture_output=True, text=True, **kw)
    if not PARSER_DIST.exists():
        return False
    probe = (
        "const m=require(process.argv[1]);"
        "const r=m.classifyClaudeText(process.argv[2]);"
        "console.log(JSON.stringify({classification:r.classification}))"
    )
    try:
        proc = runner(["node", "-e", probe, str(PARSER_DIST), specimen], timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return False
    if proc.returncode != 0:
        return False
    try:
        return json.loads(proc.stdout.strip()).get("classification") == "usage-limit-session"
    except (json.JSONDecodeError, AttributeError):
        return False


def render_fixture_it(shape: dict, raw: str) -> str:
    """One it() block with the verbatim specimen (JSON-escaped — json.dumps
    emits a double-quoted string literal valid in TypeScript). Static-minute
    interpolation needs the specimen to actually match the shape's candidate
    (classify_shape guarantees it for real clusters); a non-matching raw
    falls back to the generic assertions instead of crashing."""
    esc = json.dumps(raw)
    m = shape["candidate"].search(raw) if shape["static_minutes"] else None
    if m is not None:
        n = int(m.group(1))
        unit = m.group(2).lower()
        minutes = n * 60 if unit == "hour" else n * 1440 if unit == "day" else n
        body = (
            f"    const result = classifyClaudeText({esc});\n"
            f"    assert.equal(result.classification, 'usage-limit-session');\n"
            f"    assert.equal(result.minutes, {minutes});\n"
        )
    else:
        body = (
            f"    const result = classifyClaudeText({esc});\n"
            f"    assert.equal(result.classification, 'usage-limit-session');\n"
            f"    assert.ok(result.minutes > 0, 'a stated end must yield a positive duration');\n"
            f"    assert.ok(result.resetsAtIST, 'a stated end must carry resetsAtIST');\n"
        )
    return (
        f"  it('parses healed phrasing [{shape['name']}] (specimen {specimen_ref(raw)})', () => {{\n"
        f"{body}  }});\n"
    )


def insert_parser_case(source: str, ts_case: str) -> str:
    """Insert before extractMinutesFromText's final `return null;`. The
    anchor regex is EOL-agnostic (the file is CRLF); the search is bounded to
    the function's own body (up to its column-0 closing brace) so anchors in
    later functions can never qualify. Refuses (returns None) when the anchor
    is missing or ambiguous within the body."""
    fn_at = source.find(FUNCTION_MARKER)
    if fn_at < 0:
        return None
    body_end = source.find("\n}", fn_at)
    if body_end < 0:
        return None
    # +2: the anchor itself ends with the function's closing brace, so the
    # window must include it (finditer's endpos is exclusive).
    matches = list(INSERT_ANCHOR_RE.finditer(source, fn_at, body_end + 2))
    if len(matches) != 1:
        return None
    if "relDurationMatch" in ts_case and "relDurationMatch" in source:
        return None  # already healed with this case
    anchor_at = matches[0].start()
    return source[:anchor_at] + ts_case + source[anchor_at:]


def build_fixture_source(existing: str | None, it_block: str) -> str:
    if existing is None:
        return FIXTURE_HEADER + it_block + "});\n"
    # Insert before the describe's closing "});" — the last line.
    stripped = existing.rstrip("\n")
    if not stripped.endswith("});"):
        return None
    return stripped[: -len("});")].rstrip("\n") + "\n" + it_block + "});\n" + "\n"


def run(cmd: list[str], cwd: Path, timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, timeout=timeout)


def heal_cluster(shape_name: str, specimen: str, now: datetime, runner=None) -> dict:
    """Heal one cluster. Returns an outcome dict for the digest report."""
    shape = next((s for s in SHAPE_LIBRARY if s["name"] == shape_name), None)
    outcome = {"shape": shape_name, "specimen": specimen_ref(specimen), "status": "skipped"}
    # Probe FIRST: a covered shape whose specimen already parses is consumed
    # quietly; only a shape the parser cannot read reaches the generator.
    if probe_parses(specimen, runner=runner):
        outcome["status"] = "already-parses"
        return outcome
    if shape is None or shape["covered"] or shape["ts_case"] is None:
        outcome["status"] = "no-template"
        return outcome

    if _dirty_files():
        outcome["status"] = "refused-dirty"
        return outcome
    parser_src = _read_preserved(PARSER_TS)
    new_parser_src = insert_parser_case(parser_src, _to_file_eol(shape["ts_case"], parser_src))
    if new_parser_src is None:
        outcome["status"] = "insert-anchor-missing"
        return outcome

    existing_fixture = _read_preserved(FIXTURE_TS) if FIXTURE_TS.exists() else None
    it_block = render_fixture_it(shape, specimen)
    if existing_fixture is not None:
        it_block = _to_file_eol(it_block, existing_fixture)
    new_fixture_src = build_fixture_source(existing_fixture, it_block)
    if new_fixture_src is None:
        outcome["status"] = "fixture-anchor-missing"
        return outcome

    _write_preserved(PARSER_TS, new_parser_src)
    _write_preserved(FIXTURE_TS, new_fixture_src)

    build = run(["npm", "run", "build"], REPO_ROOT / "pa")
    if build.returncode != 0:
        _revert(parser_src, existing_fixture)
        outcome["status"] = "build-red"
        outcome["detail"] = (build.stderr or build.stdout).strip()[-400:]
        return outcome

    lock = run(["node", str(REPO_ROOT / "pa" / "scripts" / "testlock.mjs"), "acquire", "rate-limit-parser-heal"], REPO_ROOT)
    try:
        test = run(["npm", "test", "--", "rate-limits-auto-healed", "rate-limits-classifiers"], REPO_ROOT / "pa")
    finally:
        run(["node", str(REPO_ROOT / "pa" / "scripts" / "testlock.mjs"), "release", "rate-limit-parser-heal"], REPO_ROOT)
    if test.returncode != 0:
        _revert(parser_src, existing_fixture)
        outcome["status"] = "test-red"
        outcome["detail"] = (test.stderr or test.stdout).strip()[-400:]
        return outcome

    commit = run(
        ["git", "commit", "-m",
         f"fix(pa): auto-parser: {shape_name} phrasing (retrospective self-heal, specimen {specimen_ref(specimen)})\n\n"
         f"Generated by rate_limit_parser_heal.py from a time-hint-unparsed cluster in the\n"
         f"hourly retrospective. Verbatim specimen pinned as a fixture in\n"
         f"pa/tests/rate-limits-auto-healed.test.ts. Gates: pa build exit 0; scoped suites\n"
         f"green under testlock.\n\n"
         f"Co-Authored-By: Claude Code <noreply@anthropic.com>",
         "--", str(PARSER_TS.relative_to(REPO_ROOT)).replace("\\", "/"),
         str(FIXTURE_TS.relative_to(REPO_ROOT)).replace("\\", "/")],
        REPO_ROOT,
    )
    if commit.returncode != 0:
        outcome["status"] = "commit-failed"
        outcome["detail"] = (commit.stderr or commit.stdout).strip()[-400:]
        return outcome
    sha = run(["git", "rev-parse", "--short", "HEAD"], REPO_ROOT)
    outcome["status"] = "healed"
    outcome["commit"] = sha.stdout.strip()
    return outcome


def _revert(parser_src: str, existing_fixture: str | None) -> None:
    _write_preserved(PARSER_TS, parser_src)
    if existing_fixture is None:
        FIXTURE_TS.unlink(missing_ok=True)
    else:
        _write_preserved(FIXTURE_TS, existing_fixture)


def _dirty_files() -> list[str]:
    proc = run(
        ["git", "diff", "HEAD", "--name-only",
         str(PARSER_TS.relative_to(REPO_ROOT)).replace("\\", "/"),
         str(FIXTURE_TS.relative_to(REPO_ROOT)).replace("\\", "/")],
        REPO_ROOT,
    )
    return [ln for ln in proc.stdout.splitlines() if ln.strip()]


AUTOFIX_DIST = REPO_ROOT / "pa" / "dist" / "src" / "lib" / "rate-limit-autofix.js"
AUTOFIX_TIMEOUT_S = 3 * 3600 + 300
AUTOFIX_JS = ("require(process.argv[1]).runRateLimitAutofixCli(process.argv[2]).then("
              "()=>process.exit(0),e=>{console.error(String(e&&e.stack||e));process.exit(1)})")


def outcome_path_for(request_path: Path) -> Path:
    name = request_path.name[:-5] if request_path.name.endswith(".json") else request_path.name
    return request_path.with_name(name + ".outcome.json")


def write_outcome(request_path: Path, outcome: str, reason: str = "", commit: str | None = None) -> None:
    path = outcome_path_for(request_path)
    body = {"outcome": outcome, "reason": (reason or "")[-2000:], "commitHash": commit,
            "at": datetime.now(timezone.utc).isoformat()}
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(body), encoding="utf-8")
    os.replace(tmp, path)


def template_shape_for(req: dict) -> str | None:
    """A generative SHAPE_LIBRARY shape for a time-hint-unparsed specimen, else None."""
    if req.get("missReason") != "time-hint-unparsed":
        return None
    name = classify_shape(str(req.get("specimen") or ""))
    shape = next((s for s in SHAPE_LIBRARY if s["name"] == name), None)
    return name if shape and not shape["covered"] and shape["ts_case"] else None


def run_fix_request(request_path: Path) -> dict:
    try:
        req = json.loads(request_path.read_text(encoding="utf-8"))
        if not isinstance(req, dict):
            raise ValueError("request is not an object")
    except (OSError, ValueError) as exc:
        write_outcome(request_path, "error", f"unreadable request: {exc}")
        return {"outcome": "error"}
    shape = template_shape_for(req)
    if shape:
        result = heal_cluster(shape, str(req.get("specimen") or ""), datetime.now(timezone.utc))
        write_outcome(request_path, result["status"], result.get("detail", ""), result.get("commit"))
        return {"outcome": result["status"]}
    try:
        proc = subprocess.run(
            [shutil.which("node") or "node", "-e", AUTOFIX_JS, str(AUTOFIX_DIST), str(request_path)],
            capture_output=True, text=True, timeout=AUTOFIX_TIMEOUT_S, cwd=str(REPO_ROOT))
        tail = ((proc.stderr or "") or (proc.stdout or "")).strip()[-400:]
    except (OSError, subprocess.TimeoutExpired) as exc:
        proc, tail = None, type(exc).__name__
    out_path = outcome_path_for(request_path)
    if not out_path.exists():
        write_outcome(request_path, "error", tail or "autofix exited without an outcome")
    try:
        return json.loads(out_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"outcome": "error"}


def launch_fixer(request_paths: list) -> int:
    """Start a detached `fix` run for these requests and return its pid; never waits."""
    request_paths = [Path(p) for p in request_paths]
    log_fh = open(request_paths[0].parent / "autofix.log", "a", encoding="utf-8")
    if sys.platform == "win32":
        detach = {"creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP}
    else:
        detach = {"start_new_session": True}
    try:
        proc = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "fix", *map(str, request_paths)],
            stdin=subprocess.DEVNULL, stdout=log_fh, stderr=subprocess.STDOUT,
            cwd=str(REPO_ROOT), close_fds=True, **detach)
    finally:
        log_fh.close()
    return proc.pid


def main_cli(argv: list) -> int:
    if len(argv) >= 2 and argv[0] == "fix":
        for raw in argv[1:]:
            path = Path(raw)
            try:
                run_fix_request(path)
            except Exception as exc:  # noqa: BLE001 - one bad request never stops the rest
                write_outcome(path, "error", repr(exc)[:400])
        return 0
    print("usage: rate_limit_parser_heal.py fix <request.json> [...]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main_cli(sys.argv[1:]))
