#!/usr/bin/env python3
"""AI-407: split backlog/open-bugs.md into 7 per-area section files.

Pinned design (plans/routing-policy-briefs/AI-407-build.md, decisions 1/4/5):
  slugs: bugs-infra bugs-voice-inbox bugs-routing bugs-bot bugs-tests bugs-auth
         bugs-misc (catch-all default)
  classification: DETERMINISTIC keyword map on the item title + first body
  line, case-insensitive, FIRST match wins in slug order
  voice-inbox -> routing -> auth -> bot -> tests -> infra -> misc.

Dry-run (default): prints the per-slug count table and the per-item
AI-id -> slug mapping; writes nothing.
--apply: writes the 7 files, verifies NO-LOST-ITEMS (every original AI-id
appears in exactly one new file; any loss/duplication aborts BEFORE the
delete), splices the BACKLOG.md router table rows in renderSectionTable
format, then deletes backlog/open-bugs.md.

Each item block is preserved verbatim (title, body lines, <!-- frag:... -->).
File skeleton per sectionSkeleton(): "# Open Items\n\n## <slug>\n" + blocks.

-I-safe: stdlib only; sole env input is PA_PROFILE_ROOT (optional profile root). Run from any cwd with absolute paths.
"""
import argparse
import os
import re
import sys
from pathlib import Path

# Profile-class root (BACKLOG.md, backlog/): env PA_PROFILE_ROOT if set and
# non-empty (resolver export to operator spawns), else this checkout's root
# (same path the historical literal pointed at when run from the checkout).
REPO = Path(os.environ.get("PA_PROFILE_ROOT") or Path(__file__).resolve().parents[2])
SRC = REPO / "backlog" / "open-bugs.md"
ROUTER = REPO / "BACKLOG.md"
ROUTER_TABLE_OPEN = "<!-- AUTO:BACKLOG-SECTIONS -->"
ROUTER_TABLE_CLOSE = "<!-- /AUTO:BACKLOG-SECTIONS -->"

# Slug order IS match priority (first match wins, misc last).
KEYWORDS = {
    "bugs-voice-inbox": ["voice-inbox", "voice inbox", "pwa", "ledger", "route_task", "pwa-"],
    "bugs-routing": ["model-router", "quota", "router", "routing-policy", "isagystreamworker", "failover"],
    "bugs-auth": ["auth", "relogin", "oauth", "sign-in", "signing", "pairing"],
    "bugs-bot": ["bot", "telegram"],
    "bugs-tests": ["test", "ci ", "flake", "teardown"],
    "bugs-infra": ["blackboard", "lock", "git", "bus", "claims", "reservation", "scheduler", "catchup"],
}
ORDER = ["bugs-voice-inbox", "bugs-routing", "bugs-auth", "bugs-bot", "bugs-tests", "bugs-infra"]
MISC = "bugs-misc"
ALL_SLUGS = ORDER + [MISC]

ITEM_RE = re.compile(r"^#### \[AI-(\d+)\] (.*)$", re.M)


def classify(title: str, first_body: str) -> str:
    hay = (title + "\n" + first_body).lower()
    for slug in ORDER:
        for kw in KEYWORDS[slug]:
            if kw in hay:
                return slug
    return MISC


def parse_items(text: str):
    """Return list of (id_int, title, block_text, slug). Block = title line
    through the last non-blank line before the next #### (verbatim)."""
    matches = list(ITEM_RE.finditer(text))
    if not matches:
        sys.exit("FATAL: no #### [AI-nnn] items found in " + str(SRC))
    lines = text.split("\n")
    items = []
    for i, m in enumerate(matches):
        start = text[: m.start()].count("\n")
        end = text[: matches[i + 1].start()].count("\n") if i + 1 < len(matches) else len(lines)
        block_lines = lines[start:end]
        while block_lines and block_lines[-1].strip() == "":
            block_lines.pop()
        block = "\n".join(block_lines)
        first_body = ""
        for ln in block_lines[1:]:
            if ln.strip():
                first_body = ln
                break
        slug = classify(m.group(2), first_body)
        items.append((int(m.group(1)), m.group(2), block, slug))
    return items


def render_section(slug: str, blocks) -> str:
    return "# Open Items\n\n## " + slug + "\n\n" + "\n\n".join(blocks) + "\n"


def splice_router(rows) -> str:
    """renderSectionTable format: rows sorted by rel, marker pair inclusive.
    Existing table rows for files NOT written by this split (features, process,
    ...) are preserved — this script only owns the bug-slug rows."""
    content = ROUTER.read_text(encoding="utf-8")
    lines = content.split("\n")
    opens = [i for i, l in enumerate(lines) if l.strip() == ROUTER_TABLE_OPEN]
    closes = [i for i, l in enumerate(lines) if l.strip() == ROUTER_TABLE_CLOSE]
    if len(opens) != 1 or len(closes) != 1 or opens[0] > closes[0]:
        sys.exit("FATAL: BACKLOG.md marker pair missing/duplicated/out of order")
    written_rels = {r.split("`")[1] for r in rows}
    kept = [l for l in lines[opens[0] + 1 : closes[0]] if l.strip().startswith("|") and l.split("`")[1] not in written_rels]
    block = [ROUTER_TABLE_OPEN] + sorted(rows + kept) + [ROUTER_TABLE_CLOSE]
    lines[opens[0] : closes[0] + 1] = block
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="write files + delete source")
    args = ap.parse_args()

    text = SRC.read_text(encoding="utf-8")
    items = parse_items(text)
    if len({i[0] for i in items}) != len(items):
        sys.exit("FATAL: duplicate AI-ids in source")

    by_slug = {s: [] for s in ALL_SLUGS}
    for item_id, _title, block, slug in items:
        by_slug[slug].append((item_id, block))

    # --- per-slug count table ---
    total_chars = 0
    print("slug                 items   chars")
    for slug in ALL_SLUGS:
        chars = sum(len(b) + 1 for _, b in by_slug[slug]) + len(render_section(slug, []).rstrip("\n")) + 1
        total_chars += chars
        print(f"{slug:20} {len(by_slug[slug]):5}  {chars:6}")
    print(f"{'TOTAL':20} {len(items):5}  {total_chars:6}")
    print()

    # --- per-item mapping ---
    for item_id, title, _block, slug in items:
        print(f"AI-{item_id} -> {slug}  | {title[:90]}")
    print()

    if not args.apply:
        print("DRY-RUN: no files written.")
        return

    # --- apply: write 7 files ---
    for slug in ALL_SLUGS:
        path = REPO / "backlog" / f"open-{slug}.md"
        path.write_text(render_section(slug, [b for _, b in by_slug[slug]]), encoding="utf-8", newline="\n")
        print(f"WROTE {path} ({path.stat().st_size} bytes, {len(by_slug[slug])} items)")

    # --- NO-LOST-ITEMS assert: re-read written files, compare id sets ---
    seen = {}
    for slug in ALL_SLUGS:
        path = REPO / "backlog" / f"open-{slug}.md"
        t = path.read_text(encoding="utf-8")
        for m in ITEM_RE.finditer(t):
            iid = int(m.group(1))
            if iid in seen:
                sys.exit(f"FATAL: AI-{iid} appears in BOTH {seen[iid]} and {slug}")
            seen[iid] = slug
    original = {i[0] for i in items}
    lost = original - set(seen)
    extra = set(seen) - original
    if lost or extra:
        sys.exit(f"FATAL: lost={sorted(lost)} extra={sorted(extra)} — open-bugs.md NOT deleted")
    if len(seen) != len(items):
        sys.exit(f"FATAL: count mismatch {len(seen)} != {len(items)} — open-bugs.md NOT deleted")
    print(f"NO-LOST-ITEMS OK: {len(seen)} ids, each in exactly one file.")

    # --- router table splice (renderSectionTable format, sorted by rel) ---
    rows = [f"| {s} | `backlog/open-{s}.md` |" for s in sorted(ALL_SLUGS)]
    ROUTER.write_text(splice_router(rows), encoding="utf-8", newline="\n")
    print("SPLICED BACKLOG.md router table with 7 rows.")

    # --- delete source only after all verification passed ---
    SRC.unlink()
    print(f"DELETED {SRC}")


if __name__ == "__main__":
    main()
