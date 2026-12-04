#!/usr/bin/env python3
"""Apply machine-readable backlog statuses from wave reports (AI-435).

Builder-report contract: every wave builder's FINAL report ends with one line

    backlog-status: <AI-id> | <STATUS> | <one-line evidence>

STATUS is one of FIXED, BUILT, WONTFIX, SUPERSEDED, DECLINED, OBSOLETE. The
last occurrence per AI-id wins. At landing the orchestrator runs

    python pa/scripts/apply_backlog_statuses.py --reports <files-or-dirs> \
        --session <label> [--dry-run]

For each id the script finds the `#### [AI-nnn]` block in backlog/open-*.md,
reads its `<Type> / P<pri> / OPEN -- ...` status line (em-dash or `--`), composes
`<Type> / P<pri> / <STATUS> — <evidence>` and hands it to
`pa backlog status --target <id> --status-line "<composed>" --session <label>`.
The CLI owns the archivable-shape validation (DONE_STATUS_LINE_RE in
pa/src/lib/backlog-archive.ts); it is deliberately not re-declared here.
Exit 0 if every row applied (or would apply, in dry-run), else 1.
"""
import argparse
import glob
import os
import re
import shlex
import shutil
import subprocess
import sys

STATUS_RE = re.compile(
    r"^backlog-status:\s*(AI-\d+)\s*\|\s*(FIXED|BUILT|WONTFIX|SUPERSEDED|DECLINED|OBSOLETE)\s*\|\s*(.+?)\s*$"
)
BLOCK_RE = re.compile(r"^#### \[(AI-\d+)\]")
# `<Type> / P<pri> / OPEN` followed by an em-dash, `--`, or nothing.
OPEN_LINE_RE = re.compile(r"^([A-Za-z][A-Za-z -]*?)\s*/\s*P(\d)\s*/\s*OPEN\b")
EM_DASH = "\u2014"


class ApplyError(Exception):
    pass


def parse_status_lines(text, duplicates=None):
    """Return {id: (status, evidence)}; last occurrence wins."""
    out = {}
    for line in text.splitlines():
        m = STATUS_RE.match(line)
        if not m:
            continue
        ai, st, ev = m.groups()
        if ai in out and duplicates is not None:
            duplicates.append(ai)
        out[ai] = (st, ev)
    return out


def collect_report_files(paths):
    files = []
    for p in paths:
        if os.path.isdir(p):
            files.extend(sorted(glob.glob(os.path.join(p, "*.md"))))
        elif os.path.isfile(p):
            files.append(p)
        else:
            raise ApplyError("report path not found: %s" % p)
    return files


def compose_status_line(ai, status, evidence, backlog_dir):
    for f in sorted(glob.glob(os.path.join(backlog_dir, "open-*.md"))):
        with open(f, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        for i, line in enumerate(lines):
            m = BLOCK_RE.match(line)
            if not m or m.group(1) != ai:
                continue
            nxt = lines[i + 1] if i + 1 < len(lines) else ""
            sm = OPEN_LINE_RE.match(nxt)
            if not sm:
                raise ApplyError("status line unparseable for %s: %r" % (ai, nxt[:60]))
            return "%s / P%s / %s %s %s" % (sm.group(1).strip(), sm.group(2), status, EM_DASH, evidence)
    raise ApplyError("item %s not found in %s/open-*.md" % (ai, backlog_dir))


def resolve_pa_bin(spec):
    if os.path.exists(spec):
        return [spec]
    parts = [p.strip('"') for p in shlex.split(spec, posix=(os.name != "nt"))]
    if len(parts) == 1:
        parts[0] = shutil.which(parts[0]) or parts[0]
    # Windows: a resolved .CMD/.BAT shim cannot be spawned directly by
    # subprocess.run on hardened Pythons (WinError 2) — route through cmd.exe.
    if os.name == "nt" and str(parts[0]).lower().endswith((".cmd", ".bat")):
        return ["cmd.exe", "/c"] + parts
    return parts


def apply_one(pa_bin, ai, line, session):
    cmd = pa_bin + ["backlog", "status", "--target", ai, "--status-line", line, "--session", session]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError) as e:
        raise ApplyError("CLI failed to run: %s" % e)
    tail = ((r.stdout or "") + (r.stderr or "")).strip().splitlines()
    tail = tail[-1] if tail else ""
    if r.returncode != 0:
        raise ApplyError("CLI exit %d: %s" % (r.returncode, tail))
    return tail


def main(argv=None):
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--reports", nargs="+", required=True)
    ap.add_argument("--session", required=True)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--pa-bin", default="pa")
    ap.add_argument("--backlog-dir", default=os.path.join(os.path.dirname(os.path.dirname(here)), "backlog"))
    a = ap.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    try:
        files = collect_report_files(a.reports)
    except ApplyError as e:
        print("ERROR:", e)
        return 1
    dups = []
    merged = {}
    for f in files:
        with open(f, encoding="utf-8", errors="replace") as fh:
            merged.update(parse_status_lines(fh.read(), dups))
    if dups:
        print("note: duplicate backlog-status ids (last wins): %s" % ", ".join(sorted(set(dups))))

    pa_bin = resolve_pa_bin(a.pa_bin)
    rows, bad = [], 0
    for ai in sorted(merged, key=lambda s: int(s[3:])):
        st, ev = merged[ai]
        try:
            line = compose_status_line(ai, st, ev, a.backlog_dir)
            res = "DRY-RUN" if a.dry_run else apply_one(pa_bin, ai, line, a.session)
            rows.append((ai, "ok", line if a.dry_run else res))
        except ApplyError as e:
            bad += 1
            rows.append((ai, "FAIL", str(e)))
    print("%-8s %-5s %s" % ("ID", "RES", "DETAIL"))
    for r in rows:
        print("%-8s %-5s %s" % r)
    print("%d item(s), %d failed%s" % (len(rows), bad, " (dry-run)" if a.dry_run else ""))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
