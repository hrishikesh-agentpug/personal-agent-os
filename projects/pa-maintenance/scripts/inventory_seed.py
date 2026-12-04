#!/usr/bin/env python3
"""Inventory seeder + recurring nightly sweep for inventory/*.md AUTO regions.

Modes:
  --sweep [--apply]   Recurring nightly sweep (update-brain Step 1): seed missing
                      glob-set entries, prune entries whose file is gone from both
                      git and the filesystem, emit integrity findings as JSON on
                      stdout. Report-only without --apply; exit 0 with findings,
                      exit 1 only on operational abort.
  --migrate [--apply] One-shot relocation after an OWNERSHIP change (2026-10-23):
                      moves every entry line whose OWNERSHIP route is another
                      destination into that destination, verbatim, and prints
                      JSON {moved, dropped_identical, changed, totals}.
                      Report-only without --apply; exit 1 on operational abort.
  --dry-run/--apply/--check   One-time 2026-08-31 seeder behavior (kept working).

OWNERSHIP below is the SINGLE mapping source for glob -> destination; the live
skill carries no mapping lines of its own. Glob grammar: `*` = one path segment,
`**` = recursive; exclusions remove their own scope. Split semantics documented
inline (pa/tests splits by the FIRST path segment after pa/tests/).
One destination class is MARKERLESS (MARKERLESS_DESTS): swept by the same
path-anchored recognition over the whole file, seeded by appending, pruned
anywhere — it carries no AUTO marker pair by design.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import PurePosixPath


# OWNERSHIP map — single mapping source (plan 2026-09-11, A1; supersedes the
# 2026-08-31 15-row map: adds the documented a-f/g-z project split, the a-m/n-z
# pa/tests split, and projects/*/src/** coverage).
# Grammar: glob → dest_file, optionally with exclusions (scope-removed).
OWNERSHIP = [
    ("pa/src/*.ts", "inventory/pa-core.md", []),
    ("pa/src/commands/*.ts", "inventory/pa-commands.md", []),
    ("pa/src/lib/*.ts", "inventory/pa-lib-auto.md", []),
    # ^ 2026-10-16 pa-lib split: the destination is the marker-free stub
    # companion (MARKERLESS_DESTS below) — pa-lib.md itself is hand-maintained
    # from that date and must never be seeded again.
    ("projects/telegram-bot/src/*.ts", "inventory/telegram-bot.md", []),
    ("pa/scripts/**", "inventory/scripts-and-hooks.md", ["pa/scripts/tests/**"]),
    (".github/workflows/pii-scan.yml", "inventory/scripts-and-hooks.md", []),
    # pa/tests split by the FIRST path segment after pa/tests/ (headers of
    # tests.md/tests-nz.md/tests-sz.md document the letter ranges); the `/**`
    # rows carry that same first-segment split into subdirectories.
    # 2026-10-23 split: n-z reached 35,087 chars against the 33,000
    # auto-managed budget, so s-z and every non-letter first character moved
    # to tests-sz.md; tests-nz.md keeps its historical name and holds n-r.
    # Move existing rows with `--migrate`, never by hand.
    ("pa/tests/[a-m]*", "inventory/tests.md", []),
    ("pa/tests/[n-r]*", "inventory/tests-nz.md", []),
    ("pa/tests/[!a-r]*", "inventory/tests-sz.md", []),
    ("pa/tests/[a-m]*/**", "inventory/tests.md", []),
    ("pa/tests/[n-r]*/**", "inventory/tests-nz.md", []),
    ("pa/tests/[!a-r]*/**", "inventory/tests-sz.md", []),
    ("pa/scripts/tests/**", "inventory/tests-projects.md", []),
    # voice-inbox's rows MUST precede the general projects/*/tests/** and
    # projects/*/src/tests/** rows below (first-match-wins, per
    # ownership_route) -- 2026-10-23 split: voice-inbox's two test trees were
    # 20.5k of tests-projects.md's 35.0k chars and its fastest-growing content.
    # python tests/** + src/tests a-m -> one file; src/tests n-z + non-letter
    # -> the -nz file.
    ("projects/voice-inbox/tests/**", "inventory/tests-projects-voice-inbox.md", []),
    ("projects/voice-inbox/src/tests/[a-m]*", "inventory/tests-projects-voice-inbox.md", []),
    ("projects/voice-inbox/src/tests/[a-m]*/**", "inventory/tests-projects-voice-inbox.md", []),
    ("projects/voice-inbox/src/tests/[!a-m]*", "inventory/tests-projects-voice-inbox-nz.md", []),
    ("projects/voice-inbox/src/tests/[!a-m]*/**", "inventory/tests-projects-voice-inbox-nz.md", []),
    ("projects/*/tests/**", "inventory/tests-projects.md", ["projects/telegram-bot/**"]),
    ("projects/*/scripts/tests/**", "inventory/tests-projects.md", []),
    # telegram-bot's own row MUST precede the general projects/*/src/tests/**
    # row below (first-match-wins, per ownership_route) -- 2026-09-17 split:
    # telegram-bot's test tree alone was over half of tests-projects.md's
    # content and pushed it over its 33,000-char budget. Reordering only (no
    # new exclusion needed on the general row below -- this row wins first).
    ("projects/telegram-bot/src/tests/**", "inventory/tests-projects-telegram-bot.md", []),
    ("projects/*/src/tests/**", "inventory/tests-projects.md", []),
    # Project rows: a-f vs g-z split, telegram-bot excluded everywhere.
    ("projects/[a-f]*/scripts/**", "inventory/projects.md",
     ["projects/*/scripts/tests/**", "projects/telegram-bot/**"]),
    ("projects/[!a-f]*/scripts/**", "inventory/projects-gz.md",
     ["projects/*/scripts/tests/**", "projects/telegram-bot/**"]),
    ("projects/[a-f]*/src/**", "inventory/projects.md",
     ["projects/*/src/tests/**", "projects/telegram-bot/**"]),
    ("projects/[!a-f]*/src/**", "inventory/projects-gz.md",
     ["projects/*/src/tests/**", "projects/telegram-bot/**"]),
    ("projects/[a-f]*/README.md", "inventory/projects.md", ["projects/telegram-bot/**"]),
    ("projects/[a-f]*/CLAUDE.md", "inventory/projects.md", ["projects/telegram-bot/**"]),
    ("projects/[a-f]*/REAUTH.md", "inventory/projects.md", ["projects/telegram-bot/**"]),
    ("projects/[!a-f]*/README.md", "inventory/projects-gz.md", ["projects/telegram-bot/**"]),
    ("projects/[!a-f]*/CLAUDE.md", "inventory/projects-gz.md", ["projects/telegram-bot/**"]),
    ("projects/[!a-f]*/REAUTH.md", "inventory/projects-gz.md", ["projects/telegram-bot/**"]),
]

OWNERSHIP_DESTS = []
for _glob, _dest, _excl in OWNERSHIP:
    if _dest not in OWNERSHIP_DESTS:
        OWNERSHIP_DESTS.append(_dest)

# Marker pairs to locate in destination files
MARKER_OPEN = "<!-- AUTO:FILE-INVENTORY-"
MARKER_CLOSE = "<!-- /AUTO:FILE-INVENTORY-"

# Marker-free destinations (pa-lib split, 2026-10-16): swept like any other
# destination — path-anchored entry recognition over the WHOLE file, seed
# appends at end, prune anywhere — but with NO AUTO marker pair. The 2026-09-06
# companion rule (stubs-in-source + marker-free manual companion) applied to
# the seeded side itself: the stub file must not look auto-regenerated to any
# marker-keyed linter, and must sit outside the docs-lint budgets (enforced in
# pa/src/lib/docs-lint.ts, which skips this exact filename).
MARKERLESS_DESTS = frozenset({"inventory/pa-lib-auto.md"})

# Description derivation: FIRST match wins, ≤140 chars, ends with period, no newlines/backticks
DERIVATION_RULES = [
    # 1. Python docstring first sentence
    (r'"""(.{1,140}?\.?)"""', 1),
    # 2. Leading // or # comment block (.ts/.js/.mjs/.py/extensionless)
    (r'^(?://|#) (.{1,140}?\.?)$', 1),
    # 3. First describe('…') or it('…') title string (.ts/.js)
    (r'(?:describe|it)\([\'"](.{1,140}?)[\'"]', 1),
    # 4. First Markdown heading text (.md)
    (r'^#+ (.{1,140}?\.?)$', 1),
    # 5. Fallback by extension
]

# Sweep entry-line recognition inside an AUTO region: "    -   <path>: <desc>"
SWEEP_ENTRY_RE = re.compile(r'^\s*-\s+(.*)$')

# Floor gate: a render that shrinks a ≥25-line file by >20% is aborted.
SWEEP_FLOOR_MIN_OLD_LINES = 25
SWEEP_FLOOR_RATIO = 0.8

# Legacy (2026-08-31 one-time seeder): kept because test_inventory_seed.py
# depends on it. The skill no longer carries mapping lines to validate against;
# the sweep's own integrity findings replace this check.
LEGACY_VALIDATION_NOTE = "superseded by --sweep integrity findings"


def parse_update_brain_mapping(text: str) -> dict:
    """Parse the live skill body's mapping lines (§2.2 grammar). Returns dict or None on failure."""
    mappings = []
    for line in text.splitlines():
        line = line.strip()
        if not line or not line.startswith("- "):
            continue
        # Match: - `<glob>` → `inventory/<file>.md` (excl. `<glob>`, `<glob>`)
        match = re.match(
            r'-? `([^`]+)` → `(inventory/[a-z-]+\.md)`(?: \(excl\. ((?:`[^`]+`(?:, )?)+)\))?$',
            line
        )
        if not match:
            continue
        glob, dest, excl_str = match.groups()
        exclusions = []
        if excl_str:
            # Parse exclusions: `glob1`, `glob2`, ...
            exclusions = [e.strip('`') for e in excl_str.split(', ')]
        mappings.append((glob, dest, exclusions))
    return {"mappings": mappings} if mappings else None


def validate_mapping(skills_dir: str) -> bool:
    """Legacy: parse live skill body and compare against OWNERSHIP. Exit 2 on drift.

    Superseded by --sweep integrity findings (the skill no longer carries
    mapping lines); kept only because test_inventory_seed.py depends on it.
    """
    skill_path = os.path.join(skills_dir, "update-brain", "skill.md")
    if not os.path.exists(skill_path):
        return False  # Not present = not validated (acceptable for test)

    with open(skill_path, 'r', encoding='utf-8') as f:
        content = f.read()

    parsed = parse_update_brain_mapping(content)
    if parsed is None:
        return False  # Empty parse is acceptable (skill may be in transition)

    # Build OWNERSHIP dict for comparison
    ownership_dict = {}
    for glob, dest, excl in OWNERSHIP:
        key = (glob, tuple(sorted(excl)))
        ownership_dict[key] = dest

    # Build parsed dict
    parsed_dict = {}
    for glob, dest, excl in parsed["mappings"]:
        key = (glob, tuple(sorted(excl)))
        parsed_dict[key] = dest

    # Compare
    if ownership_dict != parsed_dict:
        print("MAPPING DRIFT DETECTED:", file=sys.stderr)
        print(" OWNERSHIP map:", ownership_dict, file=sys.stderr)
        print(" Parsed map:  ", parsed_dict, file=sys.stderr)
        sys.exit(2)

    return True


def list_tracked_files(repo_root: str, injected=None) -> list[str] | None:
    """Return tracked git files, or injected list. Returns None on git failure."""
    if injected is not None:
        return injected

    try:
        result = subprocess.run(
            ['git', '-C', repo_root, 'ls-files'],
            capture_output=True,
            text=True,
            check=True,
            encoding='utf-8',
            errors='replace'
        )
        return result.stdout.splitlines()
    except subprocess.CalledProcessError:
        return None


def glob_matches(path: str, pattern: str) -> bool:
    """Check if path matches glob pattern using PurePosixPath.full_match.

    Per spec §5.7: * matches ONE segment only, ** matches recursively.
    This is the correct semantics for the scan, not fnmatch which treats *
    as matching across / separators.
    """
    # Normalize to forward slashes
    norm_path = path.replace('\\', '/')
    path_obj = PurePosixPath(norm_path)

    # Convert glob pattern to full_match pattern:
    # - * stays as * (one segment)
    # - ** stays as ** (recursive)
    # - We need to use full_match() which requires Python 3.13+
    # For compatibility, implement segment-based matching

    # Split pattern into segments
    pattern_segments = pattern.split('/')
    path_segments = norm_path.split('/')

    # Match segment-by-segment
    pi = 0  # path index
    si = 0  # segment (pattern) index

    while si < len(pattern_segments) and pi < len(path_segments):
        pat_seg = pattern_segments[si]
        path_seg = path_segments[pi]

        if pat_seg == '**':
            # ** matches zero or more segments
            # Check if next pattern segment exists
            if si + 1 < len(pattern_segments):
                # Find next matching segment
                next_pat = pattern_segments[si + 1]
                # Consume path segments until we find a match for next_pat
                while pi < len(path_segments):
                    if segment_matches(path_seg, next_pat):
                        # Found it, advance both and break
                        si += 1
                        break
                    pi += 1
                    if pi < len(path_segments):
                        path_seg = path_segments[pi]
                continue
            else:
                # ** is last segment, matches rest
                return True
        elif segment_matches(path_seg, pat_seg):
            pi += 1
            si += 1
        else:
            return False

    # Handle trailing **
    if si < len(pattern_segments) and pattern_segments[si] == '**':
        return True

    # Must match all segments
    return si == len(pattern_segments) and pi == len(path_segments)


def segment_matches(path_seg: str, pattern_seg: str) -> bool:
    """Check if a single path segment matches a pattern segment.

    Pattern segments can contain * (matches any characters within the segment)
    and [a-f]/[!a-f] character classes. fnmatchcase keeps the a-m / a-f splits
    case-stable regardless of platform path casing.
    """
    import fnmatch
    return fnmatch.fnmatchcase(path_seg, pattern_seg)


def ownership_route(norm_path: str) -> str | None:
    """Return the destination file for a normalized path per OWNERSHIP.

    First non-excluded match wins. Returns None when no glob row claims the
    path (hand-curated territory — never seeded, never pruned).
    """
    for glob, dest_file, exclusions in OWNERSHIP:
        excluded = False
        for excl_glob in exclusions:
            if glob_matches(norm_path, excl_glob):
                excluded = True
                break
        if excluded:
            continue
        if glob_matches(norm_path, glob):
            return dest_file
    return None


def derive_description(file_path: str, content: str) -> str:
    """Derive a one-line description from file content. ≤140 chars, ends with period."""
    # Try derivation rules in order
    for pattern, group_idx in DERIVATION_RULES:
        match = re.search(pattern, content, re.MULTILINE | re.DOTALL)
        if match:
            desc = match.group(group_idx).strip()
            # Truncate at 140 if longer
            if len(desc) > 140:
                desc = desc[:140]
                # Try to end at word boundary
                last_space = desc.rfind(' ', 0, 140)
                if last_space > 0:
                    desc = desc[:last_space]
            if not desc.endswith('.'):
                desc += '.'
            return desc

    # Fallback by extension
    ext = os.path.splitext(file_path)[1].lower()
    stem = os.path.basename(file_path)
    norm_path = file_path.replace('\\', '/')

    if ext == '.py':
        if '/tests/' in norm_path or 'tests/' in norm_path:
            return f"Unit tests for {os.path.splitext(stem)[0]}."
        return f"Script {os.path.splitext(stem)[0]}."
    elif ext in ('.ts', '.js', '.mjs'):
        if '/tests/' in norm_path or 'tests/' in norm_path:
            return "Test support module."
        return f"Module {os.path.splitext(stem)[0]}."
    elif ext == '.md':
        return "Doc."
    elif ext == '.txt':
        return "Requirements list."
    elif ext == '.json':
        return "Data fixture."
    else:
        return "Hook script."


def get_destination_marker_path(dest_file: str, repo_root: str | None = None) -> str:
    """Convert inventory/*.md to full path, resolved against --repo-root (not cwd)."""
    base = repo_root if repo_root is not None else os.getcwd()
    return os.path.join(base, *dest_file.split('/'))


def read_file_content(file_path: str) -> str:
    """Read file content with UTF-8 encoding."""
    with open(file_path, 'r', encoding='utf-8') as f:
        return f.read()


def read_file_raw(file_path: str) -> str | None:
    """Read file content WITHOUT newline translation (EOL-faithful). None if absent."""
    try:
        with open(file_path, 'r', encoding='utf-8', newline='') as f:
            return f.read()
    except OSError:
        return None


def write_file_content(file_path: str, content: str) -> None:
    """Write content atomically (tmp + os.replace)."""
    # Detect file's dominant EOL
    with open(file_path, 'rb') as f:
        raw = f.read()
    eol = b'\r\n' if b'\r\n' in raw[:4096] else b'\n'

    # Write to tmp
    tmp_path = file_path + '.tmp'
    with open(tmp_path, 'w', encoding='utf-8', newline='') as f:
        # Ensure content ends with newline
        if content and not content.endswith('\n'):
            content += '\n'
        f.write(content)

    os.replace(tmp_path, file_path)


def check_markers(content: str, dest_name: str) -> tuple[bool, str]:
    """Verify marker pair exists and is unique. Returns (ok, error_msg)."""
    # Extract marker name from dest file
    marker_name = dest_name.replace('inventory/', '').replace('.md', '').upper().replace('-', '-')

    open_marker = f"{MARKER_OPEN}{marker_name} -->"
    close_marker = f"{MARKER_CLOSE}{marker_name} -->"

    open_count = content.count(open_marker)
    close_count = content.count(close_marker)

    if open_count == 0 and close_count == 0:
        return False, f"No markers found for {dest_name}"
    if open_count != 1 or close_count != 1:
        return False, f"Marker pair not unique in {dest_name} (open={open_count}, close={close_count})"
    return True, ""


def find_missing_entries(tracked_files: list[str], repo_root: str | None = None) -> dict:
    """Return {dest_file: [missing_paths]} for all glob-set files without entries."""
    missing = {}
    seen_paths: set = set()

    for glob, dest_file, exclusions in OWNERSHIP:
        dest_missing = []

        # Apply glob pattern to tracked files
        for path in tracked_files:
            # Normalize to forward slashes
            norm_path = path.replace('\\', '/')

            # Check exclusions first
            excluded = False
            for excl_glob in exclusions:
                if glob_matches(norm_path, excl_glob):
                    excluded = True
                    break

            if excluded:
                continue

            # Check if matches main glob
            if glob_matches(norm_path, glob):
                # Check if already has entry in destination file
                dest_path = get_destination_marker_path(dest_file, repo_root)
                if not os.path.exists(dest_path):
                    continue  # Skip if dest doesn't exist yet

                content = read_file_content(dest_path)
                entry_line = f"    -   {path}:"

                if entry_line not in content and norm_path not in seen_paths:
                    # seen_paths: a path matching several rows (e.g. both
                    # pa/tests/[a-m]* and pa/tests/[a-m]*/) must seed once.
                    seen_paths.add(norm_path)
                    dest_missing.append(path)

        if dest_missing:
            missing[dest_file] = dest_missing

    return missing


def check_duplicate_entries(tracked_files: list[str], repo_root: str | None = None) -> None:
    """Check if any glob-set path has entries in multiple files. Exit 4 if found."""
    entry_locations = {}  # path -> set(dest_files)

    for glob, dest_file, exclusions in OWNERSHIP:
        dest_path = get_destination_marker_path(dest_file, repo_root)
        if not os.path.exists(dest_path):
            continue

        content = read_file_content(dest_path)

        for path in tracked_files:
            norm_path = path.replace('\\', '/')

            # Check exclusions
            excluded = False
            for excl_glob in exclusions:
                if glob_matches(norm_path, excl_glob):
                    excluded = True
                    break

            if excluded:
                continue

            if glob_matches(norm_path, glob):
                entry_line = f"    -   {path}:"
                if entry_line in content:
                    if path not in entry_locations:
                        entry_locations[path] = set()
                    entry_locations[path].add(dest_file)

    # Check for duplicates across DIFFERENT destination files
    for path, dest_files in entry_locations.items():
        if len(dest_files) > 1:
            # Check if all destinations are the same (multiple globs agreeing on routing)
            if len(dest_files) > 1:
                unique_dests = list(dest_files)
                if len(set(unique_dests)) > 1:
                    print("DUPLICATE ENTRIES FOUND:", file=sys.stderr)
                    print(f"  {path} appears in multiple inventory files: {', '.join(unique_dests)}", file=sys.stderr)
                    sys.exit(4)


def insert_missing_entries(missing: dict, tracked_files: list[str], repo_root: str | None = None) -> int:
    """Insert missing entries into destination files. Return count inserted."""
    total_inserted = 0

    for dest_file, paths in missing.items():
        dest_path = get_destination_marker_path(dest_file, repo_root)

        if not os.path.exists(dest_path):
            print(f"ERROR: Destination file does not exist: {dest_path}", file=sys.stderr)
            continue

        content = read_file_content(dest_path)

        # Detect EOL
        with open(dest_path, 'rb') as f:
            raw = f.read()
        eol = '\r\n' if b'\r\n' in raw[:4096] else '\n'

        if dest_file in MARKERLESS_DESTS:
            # Marker-free companion: append at end of file instead of before a
            # close marker. Entry format is byte-identical to the sweep's.
            if content and not content.endswith('\n'):
                content += eol
            insertions = []
            for path in paths:
                base = repo_root if repo_root is not None else os.getcwd()
                file_path = os.path.join(base, path.replace('/', os.sep))
                if not os.path.exists(file_path):
                    desc = f"Module {os.path.splitext(path)[0]}."
                else:
                    file_content = read_file_content(file_path)
                    desc = derive_description(path, file_content)
                insertions.append(f"    -   {path}: {desc}")
            new_content = content + eol.join(insertions) + eol
            write_file_content(dest_path, new_content)
            total_inserted += len(paths)
            continue

        # Verify markers
        ok, err = check_markers(content, dest_file)
        if not ok:
            print(f"ERROR: {err}", file=sys.stderr)
            continue

        # Find close marker position
        close_marker = f"{MARKER_CLOSE}"
        close_pos = content.find(close_marker)
        if close_pos == -1:
            continue

        # Build insertions
        insertions = []
        for path in paths:
            # Read file content for derivation
            base = repo_root if repo_root is not None else os.getcwd()
            file_path = os.path.join(base, path.replace('/', os.sep))
            if not os.path.exists(file_path):
                desc = f"Module {os.path.splitext(path)[0]}."
            else:
                file_content = read_file_content(file_path)
                desc = derive_description(path, file_content)

            entry = f"    -   {path}: {desc}{eol}"
            insertions.append(entry)

        # Insert immediately before close marker
        new_content = content[:close_pos] + eol.join(insertions) + eol + content[close_pos:]

        # Write atomically
        write_file_content(dest_path, new_content)
        total_inserted += len(paths)

    return total_inserted


def verify_corpus(baseline_file: str, repo_root: str | None = None) -> int:
    """Verify no corpus loss vs baseline. Exit 3 if any missing."""
    if not os.path.exists(baseline_file):
        print(f"ERROR: Baseline file not found: {baseline_file}", file=sys.stderr)
        sys.exit(3)

    with open(baseline_file, 'r', encoding='utf-8') as f:
        baseline_lines = set(line.strip() for line in f if line.strip())

    # Read current corpus
    current_lines = set()
    for glob, dest_file, exclusions in OWNERSHIP:
        dest_path = get_destination_marker_path(dest_file, repo_root)
        if not os.path.exists(dest_path):
            continue

        content = read_file_content(dest_path)
        for line in content.splitlines():
            line = line.strip()
            if line.startswith('- '):
                current_lines.add(line)

    # Check for missing
    missing = baseline_lines - current_lines
    if missing:
        print("CORPUS LOSS DETECTED:", file=sys.stderr)
        for line in missing:
            print(f"  {line}", file=sys.stderr)
        sys.exit(3)

    return 0


# ---------------------------------------------------------------------------
# Recurring sweep (--sweep)
# ---------------------------------------------------------------------------

def sweep_marker_strings(dest_file: str) -> tuple[str, str]:
    """Exact open/close marker strings for a destination file."""
    name = dest_file.replace('inventory/', '').replace('.md', '').upper()
    return f"{MARKER_OPEN}{name} -->", f"{MARKER_CLOSE}{name} -->"


def sweep_entry_candidate(line: str) -> str | None:
    """Extract the entry path candidate from a region line, or None if not an entry.

    Entry form: "    -   <path>: <desc>" (whitespace-lenient). Returns the text
    between the dash and the first colon, stripped.
    """
    m = SWEEP_ENTRY_RE.match(line)
    if not m:
        return None
    rest = m.group(1)
    if ':' in rest:
        candidate = rest.split(':', 1)[0]
    else:
        candidate = rest
    candidate = candidate.strip()
    return candidate or None


def sweep_strip_annotation(candidate: str) -> str:
    """Strip one trailing parenthesized annotation, e.g. 'path (wave, 2026-08-24)' → 'path'."""
    return re.sub(r'\s*\([^()]*\)\s*$', '', candidate).strip()


def sweep_judge(candidate: str) -> tuple[str | None, str | None]:
    """Judge a region-entry path candidate against OWNERSHIP.

    Returns (form, dest): the first form of the path (annotation-stripped bare
    path preferred over the raw candidate) that an OWNERSHIP glob row claims,
    and its destination — or (None, None) when no row claims it (hand-curated).

    A candidate containing a comma is a hand-curated MULTI-FILE line
    ("a.test.ts, b.test.ts (wave): ..."); `*` would cross the commas and
    "match" it, but it is not a path — it never routes, so it is never pruned.
    """
    forms = [candidate]
    stripped = sweep_strip_annotation(candidate)
    if stripped and stripped != candidate:
        # Prefer the bare path: a trailing ** row would otherwise match the
        # annotated suffix too, and identity (tracked-set membership) is the
        # bare path's job.
        forms.insert(0, stripped)
    if ',' in forms[0]:
        return None, None
    for form in forms:
        dest = ownership_route(form)
        if dest is not None:
            return form, dest
    return None, None


def sweep_present_paths(raw: str) -> set:
    """Every path an entry-shaped line anywhere in the file names: the raw
    candidate plus its annotation-stripped form (prune's recognition)."""
    present = set()
    for line in raw.splitlines():
        candidate = sweep_entry_candidate(line)
        if candidate is None:
            continue
        present.add(candidate)
        present.add(sweep_strip_annotation(candidate))
    return present


def sweep_on_disk(norm_path: str, repo_root: str) -> bool:
    """True when the path exists on disk under repo-root (in-flight untracked work)."""
    return os.path.exists(os.path.join(repo_root, *norm_path.split('/')))


def sweep_count_markers(lines: list, open_s: str, close_s: str) -> tuple[int, int]:
    open_count = sum(1 for l in lines if l.strip() == open_s)
    close_count = sum(1 for l in lines if l.strip() == close_s)
    return open_count, close_count


def sweep_gate_markers(lines: list, open_s: str, close_s: str) -> bool:
    """Gate 1: marker pair present exactly once before any write."""
    open_count, close_count = sweep_count_markers(lines, open_s, close_s)
    return open_count == 1 and close_count == 1


def sweep_render_lines(lines: list, kept: list, add_lines: list,
                       open_idx: int, close_idx: int) -> list:
    """Render the new line list: region entries minus pruned, plus adds before the close marker."""
    return lines[:open_idx + 1] + kept + add_lines + lines[close_idx:]


def sweep_gate_render(new_lines: list, open_s: str, close_s: str) -> bool:
    """Gate 2: post-render, both markers still present exactly once."""
    open_count, close_count = sweep_count_markers(new_lines, open_s, close_s)
    return open_count == 1 and close_count == 1


def sweep_gate_floor(old_n: int, new_n: int) -> bool:
    """Gate 3: line floor — if old ≥25 lines, new must be ≥0.8×old."""
    if old_n < SWEEP_FLOOR_MIN_OLD_LINES:
        return True
    return new_n >= SWEEP_FLOOR_RATIO * old_n


def sweep_finding(findings: list, kind: str, detail: str) -> None:
    findings.append({"kind": kind, "detail": detail})


def sweep_derive_entry(path: str, repo_root: str) -> str:
    """Build one seeded entry line, byte-format identical to the 2026-08-31 seeder."""
    file_path = os.path.join(repo_root, path.replace('/', os.sep))
    if not os.path.exists(file_path):
        desc = f"Module {os.path.splitext(path)[0]}."
    else:
        file_content = read_file_content(file_path)
        desc = derive_description(path, file_content)
    return f"    -   {path}: {desc}"


def run_sweep(repo_root: str, apply: bool = False, tracked_injected=None):
    """Run the sweep. Returns (result_dict, operational_abort).

    result_dict shape (exactly): {files, findings, changed, totals}.
    Report-only unless apply=True. operational_abort=True means exit 1.
    """
    tracked = list_tracked_files(repo_root, tracked_injected)
    if tracked is None:
        print("ERROR: git ls-files failed for repo root: %s" % repo_root, file=sys.stderr)
        return None, True

    tracked_set = set(p.replace('\\', '/') for p in tracked)

    findings: list = []
    files_out: dict = {}
    changed: list = []

    # Load every OWNERSHIP destination (EOL-faithful)
    dest_raws: dict = {}
    for dest_file in OWNERSHIP_DESTS:
        dest_raws[dest_file] = read_file_raw(get_destination_marker_path(dest_file, repo_root))

    # Finding (ii): OWNERSHIP destination missing or marker pair not exactly once
    # (markerless destinations need only exist — no marker pair to count)
    for dest_file in OWNERSHIP_DESTS:
        raw = dest_raws[dest_file]
        if raw is None:
            sweep_finding(findings, "dest_marker_problem",
                          f"OWNERSHIP destination missing: {dest_file}")
            continue
        if dest_file in MARKERLESS_DESTS:
            continue
        open_s, close_s = sweep_marker_strings(dest_file)
        open_count = raw.count(open_s)
        close_count = raw.count(close_s)
        if open_count != 1 or close_count != 1:
            sweep_finding(findings, "dest_marker_problem",
                          f"{dest_file}: marker pair not exactly once (open={open_count}, close={close_count})")

    # Finding (i): an inventory/*.md carrying an AUTO marker but owned by no OWNERSHIP row
    inv_dir = os.path.join(repo_root, 'inventory')
    if os.path.isdir(inv_dir):
        for name in sorted(os.listdir(inv_dir)):
            if not name.endswith('.md'):
                continue
            rel = f"inventory/{name}"
            if rel in dest_raws:
                continue
            raw = read_file_raw(os.path.join(inv_dir, name))
            if raw is not None and MARKER_OPEN in raw:
                sweep_finding(findings, "orphaned_marker_file",
                              f"{rel} carries an AUTO:FILE-INVENTORY marker but is no OWNERSHIP destination")

    # Finding (iii): a tracked glob-covered path with entries in more than one file
    for path in sorted(tracked_set):
        route = ownership_route(path)
        if route is None:
            continue
        needle = f"    -   {path}:"
        hosts = [d for d, raw in dest_raws.items() if raw is not None and needle in raw]
        if len(hosts) > 1:
            sweep_finding(findings, "duplicate_entry",
                          f"{path}: entries in multiple inventory files ({', '.join(sorted(hosts))})")

    # Finding (iv): router table missing a row naming an OWNERSHIP destination
    router_path = os.path.join(repo_root, 'FILE_INVENTORY.md')
    router_raw = read_file_raw(router_path)
    if router_raw is None:
        sweep_finding(findings, "router_missing_row", "FILE_INVENTORY.md not found")
    else:
        table_lines = [l for l in router_raw.splitlines() if l.lstrip().startswith('|')]
        for dest_file in OWNERSHIP_DESTS:
            if not any(dest_file in l for l in table_lines):
                sweep_finding(findings, "router_missing_row",
                              f"FILE_INVENTORY.md router table has no row for {dest_file}")

    # Finding (v): an entry line sitting in a destination its OWNERSHIP route
    # does not name (2026-10-23). Prune never fires on these (it only prunes
    # paths gone from git and disk) and finding (iii) only sees exact-shape
    # duplicates, so without this finding a misplaced or resurrected row is
    # silent forever. Report-only: `--migrate --apply` is the fix.
    for dest_file in OWNERSHIP_DESTS:
        raw = dest_raws[dest_file]
        if raw is None:
            continue
        region = migrate_region(raw, dest_file)
        if region is None:
            continue  # marker problem: finding (ii) already names it
        for line in region[2]:
            candidate = sweep_entry_candidate(line)
            if candidate is None:
                continue
            form, route_dest = sweep_judge(candidate)
            if form is not None and route_dest != dest_file:
                sweep_finding(findings, "misrouted_entry",
                              f"{dest_file}: {form} routes to {route_dest} -- run inventory_seed.py --migrate --apply")

    # Classify tracked files by destination
    routed: dict = {}
    for path in sorted(tracked_set):
        route = ownership_route(path)
        if route is not None:
            routed.setdefault(route, []).append(path)

    # Per-destination seed + prune, behind gates
    pending_dests: list = []
    aborted_dests: list = []
    for dest_file in OWNERSHIP_DESTS:
        raw = dest_raws[dest_file]
        if raw is None:
            files_out[dest_file] = {"added": [], "removed": [], "preserved": 0, "unchanged": True}
            continue
        open_s, close_s = sweep_marker_strings(dest_file)
        eol = '\r\n' if '\r\n' in raw else '\n'
        lines = raw.split(eol)
        is_markerless = dest_file in MARKERLESS_DESTS

        # Gate: marker pair present and unique before any write
        # (markerless destinations recognize entries over the whole file)
        if not is_markerless and not sweep_gate_markers(lines, open_s, close_s):
            entry_n = sum(1 for l in lines if sweep_entry_candidate(l) is not None)
            files_out[dest_file] = {"added": [], "removed": [], "preserved": entry_n, "unchanged": True}
            continue

        if is_markerless:
            region = lines
        else:
            open_idx = next(i for i, l in enumerate(lines) if l.strip() == open_s)
            close_idx = next(i for i, l in enumerate(lines) if l.strip() == close_s)
            region = lines[open_idx + 1:close_idx]

        # Prune: only glob-matched paths gone from BOTH git and the filesystem
        # (absent-from-git-but-on-disk = in-flight work — the entry survives);
        # hand-curated lines survive
        kept: list = []
        removed: list = []
        for line in region:
            candidate = sweep_entry_candidate(line)
            form, route_dest = (sweep_judge(candidate)
                                if candidate is not None else (None, None))
            if (form is not None and form not in tracked_set
                    and not sweep_on_disk(form, repo_root)):
                removed.append(form)
            else:
                kept.append(line)

        # Seed: tracked paths routed here with no entry yet. Recognition matches
        # prune's (sweep_judge's): an annotated rich row `path (note): desc`
        # counts as the path's entry, so no sparse twin is seeded beside it
        # (2026-10-23; before this every annotated row grew a sparse twin and
        # a hand-deleted twin came back the same night).
        present = sweep_present_paths(raw)
        adds = [p for p in routed.get(dest_file, []) if p not in present]
        add_lines = [sweep_derive_entry(p, repo_root) for p in adds]

        unchanged = not adds and not removed
        preserved = sum(1 for l in kept if sweep_entry_candidate(l) is not None)
        files_out[dest_file] = {"added": adds, "removed": removed,
                                "preserved": preserved, "unchanged": unchanged}

        if unchanged:
            continue
        pending_dests.append(dest_file)

        if is_markerless:
            # Whole-file render: kept lines in place, adds appended at end,
            # preserving a single trailing-newline terminator element.
            body = kept
            trailing_nl = bool(body) and body[-1] == ''
            if trailing_nl:
                body = body[:-1]
            new_lines = body + add_lines + ([''] if trailing_nl else [])
        else:
            new_lines = sweep_render_lines(lines, kept, add_lines, open_idx, close_idx)

        # Gate: post-render markers exactly once (markerless has none to keep)
        if not is_markerless and not sweep_gate_render(new_lines, open_s, close_s):
            sweep_finding(findings, "aborted_render",
                          f"{dest_file}: render dropped a marker — file aborted, not written")
            aborted_dests.append(dest_file)
            continue

        # Gate: line floor (>20% shrink of a ≥25-line file aborts)
        if not sweep_gate_floor(len(lines), len(new_lines)):
            sweep_finding(findings, "aborted_floor",
                          f"{dest_file}: render shrinks {len(lines)} → {len(new_lines)} lines (<0.8x floor) — file aborted, not written")
            aborted_dests.append(dest_file)
            continue

        if apply:
            write_file_content(get_destination_marker_path(dest_file, repo_root),
                               eol.join(new_lines))
            changed.append(dest_file)
        else:
            changed.append(dest_file)  # projected change (report-only)

    totals = {
        "added": sum(len(v["added"]) for v in files_out.values()),
        "removed": sum(len(v["removed"]) for v in files_out.values()),
        "files_changed": len(changed),
        "dests": len(files_out),
        "findings": len(findings),
    }
    result = {"files": files_out, "findings": findings, "changed": changed, "totals": totals}

    # Operational abort: in apply mode, every pending destination aborted
    operational_abort = bool(apply and pending_dests
                             and len(aborted_dests) == len(pending_dests))
    return result, operational_abort


# ---------------------------------------------------------------------------
# One-shot relocation after an OWNERSHIP change (--migrate, 2026-10-23)
# ---------------------------------------------------------------------------

def migrate_region(raw: str, dest_file: str):
    """Locate a destination's entry scope.

    Returns (eol, lines, region, open_idx, close_idx) with
    region == lines[open_idx + 1:close_idx], or None when a marker
    destination's pair is not present exactly once. A markerless destination
    scopes the whole file (open_idx -1, close_idx len(lines)).
    """
    eol = '\r\n' if '\r\n' in raw else '\n'
    lines = raw.split(eol)
    if dest_file in MARKERLESS_DESTS:
        return eol, lines, lines, -1, len(lines)
    open_s, close_s = sweep_marker_strings(dest_file)
    if not sweep_gate_markers(lines, open_s, close_s):
        return None
    open_idx = next(i for i, l in enumerate(lines) if l.strip() == open_s)
    close_idx = next(i for i, l in enumerate(lines) if l.strip() == close_s)
    return eol, lines, lines[open_idx + 1:close_idx], open_idx, close_idx


def _migrate_entry_lines(region: list) -> dict:
    """Multiset of entry-shaped lines in a region (the conservation gate's unit)."""
    counts: dict = {}
    for line in region:
        if sweep_entry_candidate(line) is not None:
            counts[line] = counts.get(line, 0) + 1
    return counts


def run_migrate(repo_root: str, apply: bool = False):
    """Relocate misrouted entry lines to their OWNERSHIP route.

    Returns (result_dict, operational_abort); result_dict is None on abort.
    result_dict shape (exactly): {moved, dropped_identical, changed, totals}.
    Report-only unless apply=True.

    A line moves when sweep_judge() routes its path to a destination other
    than the file it sits in. It moves verbatim (minus the host's EOL), in
    host scan order (OWNERSHIP_DESTS order, then line order), and lands
    immediately before the destination's close marker (end of file for a
    markerless destination), joined with the destination's own EOL. A moved
    line whose exact text already sits in the destination's scope is dropped
    once instead of duplicated (recorded in dropped_identical). Hand-curated
    lines (no route, comma-joined multi-file lines) never move.

    No line-floor gate: shrinking a host is this mode's purpose. The gates
    are: every present destination's marker pair exactly once before the
    render and after it, every move target present, and conservation of
    every entry line across all destinations (before == after + dropped).
    Any gate failure aborts with nothing written.
    """
    scopes: dict = {}
    for dest_file in OWNERSHIP_DESTS:
        raw = read_file_raw(get_destination_marker_path(dest_file, repo_root))
        if raw is None:
            continue  # absent: nothing to scan; aborts below only if a move targets it
        scope = migrate_region(raw, dest_file)
        if scope is None:
            print(f"ERROR: {dest_file}: marker pair not exactly once -- "
                  "migrate aborted, nothing written", file=sys.stderr)
            return None, True
        scopes[dest_file] = scope

    moved: list = []
    incoming: dict = {}
    kept_by_dest: dict = {}
    for dest_file, (eol, lines, region, open_idx, close_idx) in scopes.items():
        kept = []
        for line in region:
            candidate = sweep_entry_candidate(line)
            form, route_dest = (sweep_judge(candidate)
                                if candidate is not None else (None, None))
            if form is not None and route_dest != dest_file:
                moved.append({"path": form, "from": dest_file, "to": route_dest})
                incoming.setdefault(route_dest, []).append((form, dest_file, line))
            else:
                kept.append(line)
        kept_by_dest[dest_file] = kept

    missing = sorted(d for d in incoming if d not in scopes)
    if missing:
        print("ERROR: migrate target missing: " + ", ".join(missing) +
              " -- create it with its marker pair first; nothing written",
              file=sys.stderr)
        return None, True

    dropped: list = []
    dropped_lines: dict = {}
    rendered: dict = {}
    for dest_file, (eol, lines, region, open_idx, close_idx) in scopes.items():
        kept = kept_by_dest[dest_file]
        adds: list = []
        for form, src, line in incoming.get(dest_file, []):
            if line in kept or line in adds:
                dropped.append({"path": form, "from": src, "to": dest_file})
                dropped_lines[line] = dropped_lines.get(line, 0) + 1
            else:
                adds.append(line)
        if dest_file in MARKERLESS_DESTS:
            body = kept
            trailing_nl = bool(body) and body[-1] == ''
            if trailing_nl:
                body = body[:-1]
            new_lines = body + adds + ([''] if trailing_nl else [])
        else:
            new_lines = lines[:open_idx + 1] + kept + adds + lines[close_idx:]
            open_s, close_s = sweep_marker_strings(dest_file)
            if not sweep_gate_render(new_lines, open_s, close_s):
                print(f"ERROR: {dest_file}: render dropped a marker -- "
                      "migrate aborted, nothing written", file=sys.stderr)
                return None, True
        if new_lines != lines:
            rendered[dest_file] = (eol, new_lines)

    # Conservation gate: every entry line before == every entry line after
    # plus the identical lines dropped on arrival.
    before: dict = {}
    after: dict = dict(dropped_lines)
    for dest_file, (eol, lines, region, open_idx, close_idx) in scopes.items():
        for line, n in _migrate_entry_lines(region).items():
            before[line] = before.get(line, 0) + n
        if dest_file in rendered:
            r_eol, new_lines = rendered[dest_file]
            new_region = migrate_region(r_eol.join(new_lines), dest_file)[2]
        else:
            new_region = region
        for line, n in _migrate_entry_lines(new_region).items():
            after[line] = after.get(line, 0) + n
    if before != after:
        print("ERROR: conservation gate failed (entry lines lost or invented) -- "
              "migrate aborted, nothing written", file=sys.stderr)
        return None, True

    changed = list(rendered)
    if apply:
        for dest_file, (r_eol, new_lines) in rendered.items():
            write_file_content(get_destination_marker_path(dest_file, repo_root),
                               r_eol.join(new_lines))
    totals = {"moved": len(moved), "dropped_identical": len(dropped),
              "files_changed": len(changed)}
    return {"moved": moved, "dropped_identical": dropped,
            "changed": changed, "totals": totals}, False


def main():
    parser = argparse.ArgumentParser(
        description="Inventory seeder + recurring nightly sweep for inventory/*.md AUTO regions"
    )
    parser.add_argument('--sweep', action='store_true',
                        help='Recurring sweep: seed + prune + integrity findings as JSON (report-only unless --apply)')
    parser.add_argument('--migrate', action='store_true',
                        help='Relocate entries whose OWNERSHIP route is another destination; JSON report (report-only unless --apply)')
    parser.add_argument('--dry-run', action='store_true',
                        help='Print JSON projection of missing entries; write nothing')
    parser.add_argument('--apply', action='store_true',
                        help='Insert missing entries into inventory files (with --sweep: apply the sweep)')
    parser.add_argument('--check', action='store_true',
                        help='List missing paths (human-readable)')
    parser.add_argument('--verify-corpus', metavar='BASELINE',
                        help='Verify no corpus loss vs baseline file')
    parser.add_argument('--validate-mapping', action='store_true',
                        help='Legacy: validate OWNERSHIP map vs live skill body (superseded by --sweep findings)')
    parser.add_argument('--skills-dir', default=os.path.expanduser('~/.pa/skills'),
                        help='Override skills directory (default: ~/.pa/skills)')
    parser.add_argument('--repo-root', default=os.getcwd(),
                        help='Repository root (default: cwd)')

    args = parser.parse_args()

    if args.migrate and args.sweep:
        parser.error("--migrate and --sweep are mutually exclusive")

    # One-shot relocation mode (2026-10-23)
    if args.migrate:
        result, operational_abort = run_migrate(args.repo_root, apply=args.apply)
        if result is None:
            sys.exit(1)
        print(json.dumps(result, indent=2))
        sys.exit(1 if operational_abort else 0)

    # Recurring sweep mode
    if args.sweep:
        result, operational_abort = run_sweep(args.repo_root, apply=args.apply)
        if result is None:
            sys.exit(1)
        print(json.dumps(result, indent=2))
        sys.exit(1 if operational_abort else 0)

    # Validate mapping if requested (legacy)
    if args.validate_mapping:
        if validate_mapping(args.skills_dir):
            print("Mapping validation: PASSED")
            sys.exit(0)
        else:
            print("Mapping validation: SKIPPED (skill file not found or empty)")
            sys.exit(0)

    # Verify corpus if requested
    if args.verify_corpus:
        sys.exit(verify_corpus(args.verify_corpus, args.repo_root))

    # Get tracked files
    tracked = list_tracked_files(args.repo_root)
    if tracked is None:
        print("ERROR: git ls-files failed", file=sys.stderr)
        sys.exit(1)

    # Check for duplicates before any operation
    check_duplicate_entries(tracked, args.repo_root)

    # Find missing entries
    missing = find_missing_entries(tracked, args.repo_root)

    # --check mode
    if args.check:
        if not missing:
            print("No missing entries found.")
            sys.exit(0)
        for dest_file, paths in missing.items():
            print(f"{dest_file}:")
            for path in paths:
                print(f"  - {path}")
        sys.exit(0)

    # --dry-run mode
    if args.dry_run:
        result = {"files": {}, "total_adds": 0}
        for dest_file, paths in missing.items():
            dest_path = get_destination_marker_path(dest_file, args.repo_root)
            if os.path.exists(dest_path):
                with open(dest_path, 'r', encoding='utf-8') as f:
                    current_chars = len(f.read())
            else:
                current_chars = 0

            result["files"][dest_file] = {
                "missing": len(paths),
                "projected_chars": current_chars + sum(len(p) + 100 for p in paths)  # Rough estimate
            }
            result["total_adds"] += len(paths)

        print(json.dumps(result, indent=2))
        sys.exit(0)

    # --apply mode
    if args.apply:
        if not missing:
            print("No missing entries to insert.")
            sys.exit(0)

        inserted = insert_missing_entries(missing, tracked, args.repo_root)
        print(f"Inserted {inserted} entries into {len(missing)} files.")
        sys.exit(0)

    # If no mode specified, show help
    parser.print_help()
    sys.exit(1)


if __name__ == '__main__':
    main()
