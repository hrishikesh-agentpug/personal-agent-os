#!/usr/bin/env python3
"""Generate the canonical name/term corpus for dictation normalization (NN1 WP-A).

Builds $PA_HOME/data/name_corpus.json (default):
    {"v": 1, "generated_at": "<iso-8601 now>", "names": ["...", ...]}

PA_HOME resolution: $PA_HOME when set; otherwise ~/.pa-work when ~/.pa-work
exists, else ~/.pa.

Memory sources (every existing dir; a missing dir is skipped, not an error):
  1. ~/.claude/projects/*/memory/            (all CLI-agnostic project memories)
  2. $PA_HOME/cli-config/*/projects/*/memory/ (per-CLI project memories)
  3. the legacy Windows memory dir C:/Users/user/.claude/projects/C--Users-user/memory
     (exists only on the original Windows machine; skipped elsewhere)

Per memory dir, extracted:
  - markdown link titles from MEMORY.md lines of the form "- [Title](file.md)"
  - each *.md file's frontmatter "name:" value
  - each *.md file's first "#"/"##" heading

KB contact roster (skipped silently when absent, like every optional source):
  4. $PA_KB_PEOPLE_PATH when set — bold-lead person entries: lines of the form
     "**Full Name** — description"; the bold text is fed through the same
     titlecase pipeline as the memory sources (joined entry + individual
     tokens, stopwords apply).

Extras (hand-appendable surface, each optional, read in this order so the
first spelling of a term wins its canonical form):
  - <repo>/pa/data/name_corpus.extra.txt
  - $PA_HOME/data/name_corpus.extra.txt
One canonical term per line, "#" comments allowed. Terms pass through
verbatim (no TitleCase/stopword filtering) — they are already canonical by hand.

Output ORDERING (2026-11-24, ported 2026-11-28): extras terms come FIRST, in
extras-file order (comments stripped), then all memory+KB-derived entries
sorted case-insensitively. Deduplication is case-insensitive across both
groups and the extras entry wins. Why: keyword consumers cap the list
(deepgram keywords takes the first DEEPGRAM_KEYWORDS_MAX = 50), and the
extras file is the operator-curated core — fully sorted output would let an
alphabetical accident drop it from the cap.

Extraction rule (memory titles/headings and KB bold leads): keep TitleCase
word sequences of 2+ chars; drop tokens matching the embedded stopword list.
A sequence whose every token is non-stopword is kept BOTH as a joined entry
and as individual tokens; a sequence containing a stopword keeps only its
non-stopword tokens as separate entries. Deduplicate case-insensitively, emit
canonical TitleCase (acronyms of 2-5 uppercase letters stay uppercase).

--check: exit 0 iff the output file (the --out path, same default) parses and
generated_at is < 30 days old.

Deterministic (extras-first, derived group sorted), stdlib only.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
LEGACY_WINDOWS_MEMORY = Path(r"C:/Users/user/.claude/projects/C--Users-user/memory")
MAX_AGE_DAYS = 30

# Generic memory-title words that must never reach the corpus list. Extend freely:
# anything single and generic belongs here.
STOPWORDS = {
    "operator", "account", "status", "approved", "finals", "documents", "portfolio",
    "resume", "location", "details", "forms", "feedback", "project", "reference",
    "repo", "hard", "drive", "email", "links", "return", "never", "timeout", "heavy",
    "jobs", "logs", "long", "normalize", "known", "names", "outputs", "always",
    "async", "results", "back", "conversation", "session", "watermark",
    # extensions so single generic words never reach the list
    "main", "memory", "machine", "note", "notes", "windows", "search", "index",
    "update", "updates", "skill", "skills", "model", "test", "tests", "file",
    "files", "folder", "path", "task", "tasks", "setup", "guide", "rule", "rules",
    "check", "fix", "fixes", "delete", "deletes", "scan", "scans", "build", "builds",
    "gate", "gates", "spec", "specs", "sync", "work", "brain", "behaviour",
    "behavior", "default", "problems", "entries", "convention",
    # observed generic single-word leaks from feedback titles (2026-11-12 run)
    "act", "an", "no", "prove", "prefer", "fetching", "tools", "reaching",
    "relaunching",
    # generic Ecosystem KB bold leads that must never leak as names (2026-11-24)
    # ("operator" is already covered above)
    "father", "wife", "mother", "family", "agronomist", "authors",
    "vendors", "buyers", "organizers", "partner", "contact", "contacts",
    "referee", "recruiter",
}

WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9'\u2019-]*")
LINK_TITLE_RE = re.compile(r"^-\s+\[([^\]]+)\]\([^)]+\)")
HEADING_RE = re.compile(r"^#{1,2}\s+(.+?)\s*#*\s*$")
FM_NAME_RE = re.compile(r"^name:\s*(.+?)\s*$")
KB_BOLD_LEAD_RE = re.compile(r"^\*\*(.+?)\*\*")

# The KB contact roster is deployment-specific: it is named via
# $PA_KB_PEOPLE_PATH; when that is unset, the deployment's notes vault root
# ($PA_NOTES_ROOT, the same root the tenant-read guard resolves) is tried with
# the generic roster subpath — read only when the file actually exists there
# (never a hardcoded drive literal, which would leak a private machine
# layout and never resolve here).
def kb_people_path() -> Path | None:
    """$PA_KB_PEOPLE_PATH when set; else <notes-root>/Ecosystem KB/People &
    Contacts.md when $PA_NOTES_ROOT is set and that file exists there; else
    None (the source is skipped silently, like the other optional sources)."""
    env = os.environ.get("PA_KB_PEOPLE_PATH")
    if env:
        return Path(env).expanduser()
    notes = os.environ.get("PA_NOTES_ROOT")
    if notes:
        candidate = Path(notes).expanduser() / "Ecosystem KB" / "People & Contacts.md"
        if candidate.is_file():
            return candidate
    return None


def pa_home() -> Path:
    """$PA_HOME when set; else ~/.pa-work when it exists, else ~/.pa."""
    env = os.environ.get("PA_HOME")
    if env:
        return Path(env).expanduser()
    work = Path.home() / ".pa-work"
    if work.exists():
        return work
    return Path.home() / ".pa"


def default_out_path(home: Path) -> Path:
    return home / "data" / "name_corpus.json"


def memory_dirs(home: Path) -> list[Path]:
    """Every existing memory dir, deduplicated, glob order deterministic."""
    dirs: list[Path] = []
    dirs.extend(sorted(Path.home().glob(".claude/projects/*/memory")))
    dirs.extend(sorted(home.glob("cli-config/*/projects/*/memory")))
    dirs.append(LEGACY_WINDOWS_MEMORY)
    unique: list[Path] = []
    seen: set[Path] = set()
    for d in dirs:
        if d in seen:
            continue
        seen.add(d)
        if d.is_dir():
            unique.append(d)
    return unique


def extra_paths(home: Path) -> list[Path]:
    """Hand-appendable extras: repo-shared first, then machine-local."""
    return [
        REPO_ROOT / "pa" / "data" / "name_corpus.extra.txt",
        home / "data" / "name_corpus.extra.txt",
    ]


def is_titlecase(word: str) -> bool:
    return len(word) >= 2 and word[0].isupper()


def is_stopword(word: str) -> bool:
    return word.lower() in STOPWORDS


def canonical(word: str) -> str:
    """Canonical TitleCase; short all-caps tokens (acronyms) stay uppercase."""
    stripped = word.strip("'")
    if len(stripped) <= 5 and stripped.isupper():
        return stripped
    return stripped[0].upper() + stripped[1:]


def titlecase_entries(text: str, out: set[str]) -> None:
    """Extract TitleCase word sequences from a title/heading line."""
    words = WORD_RE.findall(text)
    run: list[str] = []
    runs: list[list[str]] = []
    for word in words:
        if is_titlecase(word):
            run.append(word)
        else:
            if run:
                runs.append(run)
                run = []
    if run:
        runs.append(run)

    for seq in runs:
        kept = [w for w in seq if not is_stopword(w)]
        if kept and len(kept) == len(seq):
            out.add(" ".join(canonical(w) for w in kept))
        out.update(canonical(w) for w in kept)


def source_titles(memory_dir: Path) -> list[str]:
    """Link titles from MEMORY.md lines like '- [Title](file.md)'."""
    titles: list[str] = []
    # (OSError, ValueError): ValueError covers UnicodeDecodeError — an odd
    # (non-UTF-8) memory file must be skipped, never crash the generator.
    try:
        lines = (memory_dir / "MEMORY.md").read_text(encoding="utf-8").splitlines()
    except (OSError, ValueError):
        return titles
    for line in lines:
        match = LINK_TITLE_RE.match(line.strip())
        if match:
            titles.append(match.group(1))
    return titles


def file_extractions(memory_dir: Path) -> list[str]:
    """Each *.md file's frontmatter name: value and first #/## heading."""
    items: list[str] = []
    if not memory_dir.is_dir():
        return items
    try:
        md_files = sorted(memory_dir.glob("*.md"))
    except OSError:
        return items  # unreadable dir — skip it, never crash the walk
    for path in md_files:
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, ValueError):
            # OSError: vanished/unreadable file. ValueError: UnicodeDecodeError
            # on a non-UTF-8 memory file — skip the file, never crash.
            continue
        if lines and lines[0].strip() == "---":
            for line in lines[1:]:
                if line.strip() == "---":
                    break
                match = FM_NAME_RE.match(line)
                if match:
                    items.append(match.group(1))
                    break
        for line in lines:
            match = HEADING_RE.match(line)
            if match:
                items.append(match.group(1))
                break
    return items


def extra_terms(paths: list[Path]) -> list[str]:
    terms: list[str] = []
    for extra in paths:
        if not extra.is_file():
            continue
        try:
            lines = extra.read_text(encoding="utf-8").splitlines()
        except (OSError, ValueError):
            # Unreadable or non-UTF-8 extra file: skip it — never crash the
            # generator and never inject replacement chars into the corpus.
            continue
        for line in lines:
            stripped = line.split(" #", 1)[0].strip()
            if stripped and not stripped.startswith("#"):
                terms.append(stripped)
    return terms


def source_kb_people() -> list[str]:
    """Bold-lead person entries from the Ecosystem KB contact roster
    (kb_people_path()): lines of the form '**Full Name** — description'. The
    bold text is the name string; the same titlecase pipeline applies
    downstream. A missing/unreadable KB file is skipped silently, exactly
    like the other optional sources."""
    path = kb_people_path()
    names: list[str] = []
    if path is None:
        return names
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, ValueError):
        # OSError: missing/vanished/unreadable. ValueError: UnicodeDecodeError
        # on a non-UTF-8 file — skip, never crash the generator.
        return names
    for line in lines:
        match = KB_BOLD_LEAD_RE.match(line)
        if match:
            names.append(match.group(1))
    return names


def build_names(home: Path) -> list[str]:
    # Extras lead the list, in extras-file order: keyword consumers cap the
    # list (deepgram keywords), and the operator-curated core must survive
    # the cap rather than lose an alphabetical race. Dedup stays
    # case-insensitive across both groups; the extras entry wins the
    # canonical form.
    canonical_by_lower: dict[str, str] = {}
    for term in extra_terms(extra_paths(home)):
        canonical_by_lower.setdefault(term.lower(), term)
    extras_order = list(canonical_by_lower.values())

    extracted: set[str] = set()
    for memory_dir in memory_dirs(home):
        for text in source_titles(memory_dir) + file_extractions(memory_dir):
            titlecase_entries(text, extracted)
    for text in source_kb_people():
        titlecase_entries(text, extracted)
    rest: list[str] = []
    for name in sorted(extracted, key=str.lower):
        if name.lower() not in canonical_by_lower:
            canonical_by_lower[name.lower()] = name
            rest.append(name)

    return extras_order + rest


def write_corpus(out_path: Path, home: Path) -> int:
    names = build_names(home)
    payload = {
        "v": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "names": names,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"wrote {out_path} ({len(names)} names)")
    return 0


def check_corpus(out_path: Path) -> int:
    if not out_path.is_file():
        print(f"FAIL: {out_path} missing", file=sys.stderr)
        return 1
    try:
        data = json.loads(out_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"FAIL: {out_path} does not parse: {exc}", file=sys.stderr)
        return 1
    generated_at = data.get("generated_at")
    if not isinstance(generated_at, str):
        print("FAIL: missing generated_at", file=sys.stderr)
        return 1
    try:
        stamp = datetime.fromisoformat(generated_at)
    except ValueError:
        print(f"FAIL: bad generated_at: {generated_at!r}", file=sys.stderr)
        return 1
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    age = datetime.now(timezone.utc) - stamp
    if age >= timedelta(days=MAX_AGE_DAYS):
        print(f"FAIL: corpus is stale ({age.days} days old, limit {MAX_AGE_DAYS})",
              file=sys.stderr)
        return 1
    names = data.get("names")
    if not isinstance(names, list) or not names:
        print("FAIL: names missing or empty", file=sys.stderr)
        return 1
    print(f"OK: {len(names)} names, generated {age.days}d {age.seconds // 3600}h ago")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--out",
        default=None,
        help="output corpus path (default: $PA_HOME/data/name_corpus.json)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="verify the corpus file instead of writing it",
    )
    args = parser.parse_args(sys.argv[1:])
    home = pa_home()
    out_path = Path(args.out).expanduser() if args.out else default_out_path(home)
    if args.check:
        return check_corpus(out_path)
    return write_corpus(out_path, home)


if __name__ == "__main__":
    sys.exit(main())
