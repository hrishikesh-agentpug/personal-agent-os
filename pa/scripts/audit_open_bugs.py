#!/usr/bin/env python3
"""Deterministic staleness triage for backlog/open-bugs*.md (BUG-AUDIT wave, first pass).

READ-ONLY on the backlog item files: this script READS backlog/open-bugs*.md and
NEVER writes to them. Its only output is backlog/bug-audit-triage.json (a NEW
file, versioned) plus a human-readable table on stdout. No LLM judgment — pure
evidence per item:

  a. cited files      — repo-shaped paths mentioned in the body; how many are
                        missing on disk (proxy for missing at HEAD: a deleted
                        file does not exist in the working tree either).
  b. cited-file churn — for existing cited files, the newest `git log -1
                        --format=%ct` age in days.
  c. family silence   — the alert census (<PA_HOME>/alert-census.json,
                        default ~/.pa/alert-census.json); best-effort token
                        match on the item's title/body; days since lastSeen.
                        Missing/unreadable census => unknown.
  d. item age         — the `<!-- frag:YYYYMMDD-HHMMSS... -->` timestamp.

Buckets (first match wins, evaluated top to bottom):
  AUTO-STALE    majority of the cited files are missing, OR the matched alert
                family has been silent > SILENT_STALE_DAYS.
  FRESH         the matched family was seen <= FRESH_DAYS ago, OR every
                existing cited file has a known last-commit age <= FRESH_DAYS.
  NEEDS-REVIEW  everything else.

Evidence providers (file existence, commit age, census, now) are injectable so
tests run without git or the live census — see test_audit_open_bugs.py.

Usage:
  python pa/scripts/audit_open_bugs.py [--repo-root PATH] [--census PATH]
                                       [--out PATH] [--no-write]

stdlib only; safe under `python -I`.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime

# --- Thresholds (pinned by plans/routing-policy-briefs/BUGAUDIT-script.md) ----
TRIAGE_VERSION = 1
SILENT_STALE_DAYS = 90  # family silent longer than this => AUTO-STALE
FRESH_DAYS = 14         # family seen / all cited files touched within this => FRESH

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DEFAULT_CENSUS = os.path.join(os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa"), "alert-census.json")
DEFAULT_OUT = os.path.join(REPO_ROOT, "backlog", "bug-audit-triage.json")


def profile_root(default_root):
    """Profile-class root (backlog/): env PA_PROFILE_ROOT (exported by the
    resolver to operator spawns) if set and non-empty, else default_root."""
    return os.environ.get("PA_PROFILE_ROOT") or default_root

ITEM_HEADER_RE = re.compile(r"^####\s+\[([^\]\[]+)\]\s*(.*)$")
FRAG_RE = re.compile(r"<!--\s*frag:(\d{8})-(\d{6})")
# Repo-shaped path: >=1 slash-separated word segments. Trailing ':line' and
# ' (~l.NNN)' references fall outside the charset and are not captured; the
# (?<!/) lookbehind keeps the host part of 'https://host/a/b.ts' URLs out.
PATH_RE = re.compile(r"(?<![/\w.-])(?:[\w.-]+/)+[\w.-]+")
# Priority token, if present: [P0]/(P1) anywhere in the title.
PRIORITY_RE = re.compile(r"[\[(](P\d)[\])]")

# Candidate paths that are not repo-relative repo files (outside the tree,
# URLs, dotfile-relative) are dropped BEFORE the existence check so they can
# never inflate the missing-file count.
_EXCLUDED_PREFIXES = ("~", "http:", "https:", "C:/", "C:\\", "D:/", "D:\\")


@dataclass
class BugItem:
    item_id: str
    title: str
    body: str
    priority: str | None
    source_file: str
    frag_epoch: float | None


@dataclass
class Evidence:
    cited_total: int = 0
    missing: list = field(default_factory=list)
    existing: list = field(default_factory=list)
    max_churn_days: int | None = None
    family: str | None = None
    family_days: float | None = None
    age_days: float | None = None

    def line(self) -> str:
        parts = [f"cited={self.cited_total} missing={len(self.missing)}"]
        if self.missing:
            parts.append("missing=" + ",".join(self.missing[:3]) + ("…" if len(self.missing) > 3 else ""))
        parts.append(
            "churn=%s" % ("?" if self.max_churn_days is None else f"{self.max_churn_days:.0f}d")
        )
        parts.append(
            "family=%s(%s)"
            % (
                self.family or "none",
                "?" if self.family_days is None else f"{self.family_days:.0f}d-silent",
            )
        )
        parts.append(
            "age=%s" % ("?" if self.age_days is None else f"{self.age_days:.0f}d")
        )
        return "; ".join(parts)


# ---------------------------------------------------------------- parsing ----

def parse_open_bugs(text: str, source_file: str) -> list:
    """Parse every '#### [ID] Title' item; body runs to the next item/heading."""
    items = []
    cur = None
    body_lines = []

    def flush():
        nonlocal cur, body_lines
        if cur is not None:
            body = "\n".join(body_lines).strip()
            frag = FRAG_RE.search(body)
            frag_epoch = None
            if frag:
                try:
                    frag_epoch = time.mktime(
                        datetime.strptime(frag.group(1) + frag.group(2), "%Y%m%d%H%M%S").timetuple()
                    )
                except ValueError:
                    frag_epoch = None
            prio = PRIORITY_RE.search(cur[1])
            items.append(
                BugItem(
                    item_id=cur[0],
                    title=cur[1],
                    body=body,
                    priority=prio.group(1) if prio else None,
                    source_file=source_file,
                    frag_epoch=frag_epoch,
                )
            )
        cur = None
        body_lines = []

    for line in text.splitlines():
        m = ITEM_HEADER_RE.match(line)
        if m:
            flush()
            cur = (m.group(1).strip(), m.group(2).strip())
        elif cur is not None:
            if line.startswith("## "):  # a new section ends the item body
                flush()
            else:
                body_lines.append(line)
    flush()
    return items


def extract_cited_paths(item: BugItem) -> list:
    """Repo-shaped paths mentioned in title+body, deduped, order-stable."""
    seen = []
    for raw in PATH_RE.findall(item.title + "\n" + item.body):
        cand = raw.rstrip(".")  # sentence-final period is not part of the name
        if any(cand.lower().startswith(p) for p in _EXCLUDED_PREFIXES):
            continue
        first_seg = cand.split("/", 1)[0]
        if first_seg.startswith("."):
            continue
        if not re.search(r"\.[A-Za-z0-9]{1,5}$", cand):
            continue
        if cand not in seen:
            seen.append(cand)
    return seen


# ------------------------------------------------------- evidence providers ---

def default_file_exists(repo_root, relpath) -> bool:
    return os.path.isfile(os.path.join(repo_root, relpath.replace("\\", "/")))


def default_commit_age_days(repo_root, relpath, now):
    """Days since the newest commit touching relpath; None if untracked/unknown."""
    try:
        out = subprocess.run(
            ["git", "log", "-1", "--format=%ct", "--", relpath],
            cwd=repo_root, capture_output=True, text=True, timeout=30, check=True,
        ).stdout.strip()
    except (subprocess.SubprocessError, OSError):
        return None
    if not out:
        return None
    try:
        return max(0.0, (now - float(out)) / 86400.0)
    except ValueError:
        return None


def load_census(path):
    """Tolerant read: any problem => None (family silence becomes unknown)."""
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        fams = data.get("families")
        return fams if isinstance(fams, list) else None
    except (OSError, ValueError):
        return None


def _family_tokens(name):
    return [t for t in re.split(r"[-_\s]+", str(name).lower()) if len(t) >= 4]


def match_family(item, families):
    """Best-effort: a census family matches when EVERY of its (>=4-char) name
    tokens appears in the item text; among matches the one with the most
    tokens wins, ties broken alphabetically. No confident match => None."""
    text = (item.title + "\n" + item.body).lower()
    best = None
    for fam in families:
        if not isinstance(fam, dict):
            continue
        toks = _family_tokens(fam.get("family", ""))
        if not toks or not all(t in text for t in toks):
            continue
        key = (len(toks), str(fam.get("family", "")))
        if best is None or key[0] > best[0] or (key[0] == best[0] and key[1] < best[1]):
            best = key + (fam,)
    if best is None:
        return None, None
    fam = best[2]
    last_seen = fam.get("lastSeen")
    days = None
    if isinstance(last_seen, str):
        try:
            days = (time.time() - datetime.fromisoformat(last_seen.replace("Z", "+00:00")).timestamp()) / 86400.0
        except ValueError:
            days = None
    return fam.get("family"), days


# ----------------------------------------------------------------- triage ----

def triage_item(item, prov):
    ev = Evidence()
    cands = extract_cited_paths(item)
    ev.cited_total = len(cands)
    for p in cands:
        (ev.existing if prov["file_exists"](p) else ev.missing).append(p)
    ages = [prov["commit_age_days"](p) for p in ev.existing]
    known_ages = [a for a in ages if a is not None]
    if known_ages:
        ev.max_churn_days = max(known_ages)

    families = prov["census_families"]()
    if families:
        ev.family, ev.family_days = match_family(item, families)

    if item.frag_epoch is not None:
        ev.age_days = max(0.0, (prov["now"]() - item.frag_epoch) / 86400.0)

    # AUTO-STALE: majority of cited files missing, or family silent > threshold.
    if ev.cited_total > 0 and len(ev.missing) * 2 > ev.cited_total:
        return "AUTO-STALE", f"majority of {ev.cited_total} cited file(s) missing: {', '.join(ev.missing[:3])}", ev
    if ev.family_days is not None and ev.family_days > SILENT_STALE_DAYS:
        return "AUTO-STALE", f"family '{ev.family}' silent {ev.family_days:.0f}d > {SILENT_STALE_DAYS}d", ev

    # FRESH: family seen recently, or every existing cited file touched recently.
    if ev.family_days is not None and ev.family_days <= FRESH_DAYS:
        return "FRESH", f"family '{ev.family}' seen {ev.family_days:.0f}d ago <= {FRESH_DAYS}d", ev
    if ev.existing and len(known_ages) == len(ev.existing) and ev.max_churn_days <= FRESH_DAYS:
        return "FRESH", f"all {len(ev.existing)} cited file(s) touched <= {FRESH_DAYS}d (newest {ev.max_churn_days:.0f}d)", ev

    return "NEEDS-REVIEW", "no decisive evidence either way", ev


def audit(items, prov):
    results = []
    for item in items:
        bucket, reason, ev = triage_item(item, prov)
        results.append({
            "id": item.item_id,
            "title": item.title,
            "priority": item.priority,
            "source_file": item.source_file,
            "bucket": bucket,
            "evidence": reason,
            "detail": {
                "cited_total": ev.cited_total,
                "missing": ev.missing,
                "existing": ev.existing,
                "max_churn_days": ev.max_churn_days,
                "family": ev.family,
                "family_days_silent": ev.family_days,
                "item_age_days": ev.age_days,
            },
        })
    return results


def glob_backlog_files(repo_root):
    """open-bugs*.md — covers both the monolith (open-bugs.md) and any
    post-split per-area set (open-bugs-<area>.md)."""
    import glob as _glob
    return sorted(_glob.glob(os.path.join(repo_root, "backlog", "open-bugs*.md")))


# -------------------------------------------------------------------- main ----

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--repo-root", default=None, help="explicit root for BOTH code lookups and backlog/ (default: repo root for code, $PA_PROFILE_ROOT or repo root for backlog/)")
    ap.add_argument("--census", default=DEFAULT_CENSUS)
    ap.add_argument("--out", default=None, help="triage json path (default <repo>/backlog/bug-audit-triage.json)")
    ap.add_argument("--no-write", action="store_true", help="stdout table only, no json written")
    args = ap.parse_args(argv)

    repo_root = os.path.abspath(args.repo_root or REPO_ROOT)
    # Code lookups (file_exists / git age) stay on the code root; backlog/ is P-class.
    backlog_root = repo_root if args.repo_root else os.path.abspath(profile_root(REPO_ROOT))
    now = time.time()

    files = glob_backlog_files(backlog_root)
    if not files:
        print("no backlog/open-bugs*.md files found under", backlog_root)
        return 1
    items = []
    for path in files:
        with open(path, encoding="utf-8") as fh:
            items.extend(parse_open_bugs(fh.read(), os.path.basename(path)))

    census = load_census(args.census)
    prov = {
        "file_exists": lambda p: default_file_exists(repo_root, p),
        "commit_age_days": lambda p: default_commit_age_days(repo_root, p, now),
        "census_families": lambda: census,
        "now": lambda: now,
    }
    results = audit(items, prov)

    counts = {}
    for r in results:
        counts[r["bucket"]] = counts.get(r["bucket"], 0) + 1

    print(f"open-bugs staleness triage — {len(results)} items from {len(files)} file(s) "
          f"(thresholds: silent>{SILENT_STALE_DAYS}d, fresh<={FRESH_DAYS}d)")
    for bucket in ("AUTO-STALE", "FRESH", "NEEDS-REVIEW"):
        ids = [r["id"] for r in results if r["bucket"] == bucket]
        print(f"\n{bucket} ({counts.get(bucket, 0)}):")
        for r in results:
            if r["bucket"] != bucket:
                continue
            d = r["detail"]
            churn = "?" if d["max_churn_days"] is None else f"{d['max_churn_days']:.0f}d"
            fam = d["family"] or "-"
            fdays = "?" if d["family_days_silent"] is None else f"{d['family_days_silent']:.0f}d"
            age = "?" if d["item_age_days"] is None else f"{d['item_age_days']:.0f}d"
            print(f"  {r['id']:<8} cited {d['cited_total'] - len(d['missing'])}/{d['cited_total']} "
                  f"churn {churn:>5}  fam {fam:<28} silent {fdays:>5}  age {age:>5}  | {r['evidence']}")

    if not args.no_write:
        out_path = args.out or os.path.join(backlog_root, "backlog", "bug-audit-triage.json")
        doc = {
            "version": TRIAGE_VERSION,
            "generatedAt": datetime.now().isoformat(timespec="seconds"),
            "thresholds": {"silent_stale_days": SILENT_STALE_DAYS, "fresh_days": FRESH_DAYS},
            "sources": [os.path.basename(f) for f in files],
            "counts": counts,
            "items": results,
        }
        with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(doc, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
        print(f"\ntriage json written: {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
