#!/usr/bin/env python3
"""Generate one build brief and one verify brief per work package of a phase spec.

Usage: python gen-wp-briefs.py <spec.md> <briefs-dir> <log-dir> [WP-ID ...]

The spec must use `### 4.N WP-<ID> — <title>` headings (unified-routing-brain phase specs do).
The briefs point the executor at the spec's own binding text, so the WP section is never copied
and cannot drift. The builder never commits. The verifier commits its WP's files through
`pa run commit` on PASS (multi-session protocol Rule 5a) and ends with an exact verdict line
that `lane.sh` halts on.
"""
import re
import sys
from pathlib import Path

HEADER = """**Rules (binding):**
- Absolute paths only (`{repo}/...`).
- Never write live state (`~/.pa/*`, the live ledger, or the live bot/server). Use a temp `PA_HOME` or the suite's harness.
- Never stash, reset, checkout, clean or `git add -u`. Never kill a process by image name.
- Scratch copies live under `{repo}/scratch/urb-tmp/<label>/`. Delete a junction LINK non-recursively (`[IO.Directory]::Delete(<link>, $false)`) before removing its folder.
- Build with `npm run build` and its own `@build` lock (never `PA_BUILD_LOCK=0` on a build). Run tests with `PA_BUILD_LOCK=0 PA_NO_AUTOBUILD=1 npm test -- <basenames>`.
- BLAST RADIUS ONLY: test the files you changed plus their direct importers, named by basename. Never run a whole suite. If the spec's gate names extra tests outside that radius, keep them only when the spec calls them part of this WP's gate.
- Keep a running report at `{report}`. Append each finding and gate line the moment you have it, and end it with the FINAL section. A time limit can cut you off at any moment.
- If another session's uncommitted edit blocks a file you own, STOP and report. Never overwrite it.
"""

BUILD = """# Build WP-{wp} — {title}

{header}
You are the BUILDER for WP-{wp} in the shared live repo `{repo}`.

**Read first:**
- the spec `{spec}`, sections §1 (coordination rules), §2 (pinned strings) and §3 (WP table, files and edges);
- the WP's own brief, section **{section}** "WP-{wp}", lines {start}-{end}. It BINDS: its files, preconditions (each is a STOP rule), ordered edits, tests, gate and DONE.
- The wave runbook, if the wave has one: its open-items section carries orchestrator decisions that amend specs.

**Do:**
1. Check every precondition. A failed precondition means STOP and report it; do not work around it.
2. Claim exactly the WP's files: `pa claim <files> --session wp-{wpl} --note "WP-{wp}"`.
3. Write the tests FIRST and show them failing on a scratch copy.
4. Make the ordered edits exactly, with the pinned strings byte-exact.
5. Run the WP's gate (blast radius) and capture the real `# pass N / # fail N` lines.
6. Release your claim. Do NOT commit.

## FINAL
Report:
- files changed;
- each ordered edit, done or deviated (with the reason);
- fail-first evidence;
- gate lines;
- spec gaps;
- the claim released.

End with the exact line `BUILD DONE WP-{wp}`, or `BUILD BLOCKED WP-{wp}: <reason>`.
"""

VERIFY = """# Verify WP-{wp} — {title} (ADVERSARIAL)

{header}
You are the VERIFIER for WP-{wp} in the shared live repo `{repo}`. Your job is to find what is wrong. You are a separate agent from the builder.

**Read:**
- the spec `{spec}` §1, §2, §3 and **{section}** "WP-{wp}" (lines {start}-{end}) — this BINDS;
- the builder's report at `{build_report}`;
- `git diff HEAD` on the WP's files, plus `git status` for its new files.

**Check:**
1. Every ordered edit landed as specified, with byte-exact pinned strings. Anything outside the WP's files that was changed for this WP is a defect.
2. The tests exist, match the spec's cases, and CAN FAIL. Run at most 3 mutation proofs on the highest-risk logic, in scratch copies only.
3. Re-run the WP's gate yourself (blast radius) and capture the real lines.
4. The WP's DONE criterion holds.

You may fix a small, certain defect inside the WP's own files. Log every fix.

**On PASS:** commit the WP's files, and only those (include new files):
`pa run commit -- <each file>`.
Then prove the commit landed: `git log --oneline -1` and `git status --short -- <files>` must be empty. The commit skill can exit 0 without committing, and it can time out AFTER committing. Release any claim of your own before committing.

## FINAL
Report:
- findings, each with its fix;
- gate lines;
- mutation proofs;
- the commit sha.

End with EXACTLY one line: `VERDICT: PASS WP-{wp} <sha>` or `VERDICT: FAIL WP-{wp}: <reason>`.
"""


def main():
    spec, bdir, ldir = sys.argv[1], Path(sys.argv[2]), sys.argv[3]
    only = set(sys.argv[4:])
    lines = Path(spec).read_text(encoding="utf-8").splitlines()
    heads = []
    for i, line in enumerate(lines, 1):
        m = re.match(r"^### (4\.\d+[a-z]?) WP-([A-Za-z0-9]+) — (.*)$", line)
        if m:
            heads.append((i, m.group(1), m.group(2), m.group(3).strip()))
    if not heads:
        sys.exit("no `### 4.N WP-<ID> — ` headings found in " + spec)
    end_of_4 = next((i for i, l in enumerate(lines, 1) if i > heads[-1][0] and re.match(r"^## \d", l)), len(lines))
    bdir.mkdir(parents=True, exist_ok=True)
    made = []
    for n, (start, sec, wp, title) in enumerate(heads):
        if only and wp not in only:
            continue
        end = heads[n + 1][0] - 1 if n + 1 < len(heads) else end_of_4 - 1
        repo = str(Path(__file__).resolve().parents[3])
        common = dict(wp=wp, wpl=wp.lower(), title=title, spec=spec, section="§" + sec, start=start, end=end, repo=repo)
        breport = f"{ldir}/{wp}-build-REPORT.md"
        vreport = f"{ldir}/{wp}-verify-REPORT.md"
        (bdir / f"{wp}-build.md").write_text(
            BUILD.format(header=HEADER.format(report=breport, repo=repo), **common), encoding="utf-8", newline="\n")
        (bdir / f"{wp}-verify.md").write_text(
            VERIFY.format(header=HEADER.format(report=vreport, repo=repo), build_report=breport, **common),
            encoding="utf-8", newline="\n")
        made.append(wp)
    print(" ".join(made))


if __name__ == "__main__":
    main()
