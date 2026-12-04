#!/usr/bin/env python3
"""refresh_promo_models.py — weekly free/promo model-catalog refresh for chains.sh (AI-432).

The opencode/kilo promo catalogs churn weekly. This script re-derives the
free/promo CANDIDATE TAIL of pa/scripts/free-stack/chains.sh — the three
variables OPENCODE_FREE / KILO / KILO_DISCOVER — from the live catalogs
(`opencode models`, `kilo models`) and, on drift, rewrites ONLY those three
assignment lines via an exact-string splice. INVARIABLE = the ranked HEAD
entries ONLY: the comment block plus the space-bunny and kg* entries inside
VERIFIERS/BUILDERS. EVERYTHING inside the three tail variables — including
KILO's original ranked entries — is catalog tail, droppable on drift (that is
the point: churn removal). The script verifies every non-tail line is
byte-identical after the splice and errors out rather than writing otherwise.

No drift => chains.sh is NOT written; a one-line summary is printed. Every run
(drift or not) stamps a run record into <PA_HOME>/promo-catalog-refresh.json
(last run, drift y/n, added/removed lists) so the declared weekly maintenance
job `promo-catalog-refresh` (pa/src/lib/maintenance/jobs/promo-catalog-refresh.ts)
can pace itself at >=6 days between runs.

Removed models (no longer in the catalog) are dropped from the tail by the
same splice; surviving tokens keep their current order and new candidates are
appended at the end (chains.sh doctrine: new promo candidates enter as
failover depth, never replacing the ranked head).

- `-I`-safe and stdlib-only. Never touches live state other than the single
  state json under PA_HOME (default ~/.pa).
- Test seams (used by pa/tests/promo-catalog-refresh.test.ts):
    --opencode-file F / --kilo-file F  read catalog text from files instead of
                                       running the CLIs;
    --chains PATH                      operate on a fixture chains.sh copy;
    --dump-tokens                      print the normalized candidate tokens
                                       as JSON and exit (no diff, no write);
    --dry-run                          compute the diff, print it, write nothing.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_TIMEOUT_S = 90
# The CANDIDATE TAIL — the only lines this script may ever rewrite.
TAIL_VARS = ("OPENCODE_FREE", "KILO", "KILO_DISCOVER")
# The ranked HEAD lives in these variables (plus comments); they must remain
# byte-identical or the run errors out without writing.
HEAD_VARS = ("VERIFIERS", "BUILDERS")
ASSIGN_RE = re.compile(r'^([A-Z_][A-Z0-9_]*)="(.*)"\s*$')
# Spliced tokens are vendor-controlled catalog ids, but lane.sh SOURCES the
# file — a token carrying a shell metacharacter must never reach the write.
TOKEN_RE = re.compile(r'^[A-Za-z0-9._/:-]+$')
# Catalog listing header-ish lines to skip (defensive; both CLIs list one
# model id per line, but a future column header must not become a token).
SKIP_LINE_RE = re.compile(r'^(#|$)')


def pa_home() -> Path:
    return Path(os.environ.get("PA_HOME") or (Path.home() / ".pa"))


def state_path() -> Path:
    return pa_home() / "promo-catalog-refresh.json"


def default_chains_path() -> Path:
    return Path(__file__).resolve().parent / "chains.sh"


def run_catalog(cmd: str) -> str:
    """Run `<cmd> models` with a bounded timeout and no stdin; return stdout."""
    exe = shutil.which(cmd)
    if exe is None:
        raise RuntimeError(f"catalog CLI not found on PATH: {cmd}")
    proc = subprocess.run(
        [exe, "models"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=DEFAULT_TIMEOUT_S,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"{cmd} models exited {proc.returncode}: {proc.stderr.decode('utf-8', 'replace').strip()[:300]}"
        )
    return proc.stdout.decode("utf-8", "replace")


def _catalog_tokens(text: str, keep) -> list:
    """One model id per line (first whitespace field); keep ids for which
    `keep(tok)` is true; dedupe preserving first-seen order."""
    seen = set()
    out = []
    for line in text.splitlines():
        s = line.strip()
        if SKIP_LINE_RE.match(s):
            continue
        tok = s.split()[0]
        if not keep(tok):
            continue
        if tok in seen:
            continue
        seen.add(tok)
        out.append(tok)
    return out


def _dedupe(tokens: list) -> list:
    """Order-preserving dedupe (applied to NORMALIZED tokens — two different
    raw catalog ids can normalize to the same chains-sh token, e.g. a leading
    'kilo/' stripped)."""
    seen = set()
    out = []
    for t in tokens:
        if t in seen:
            continue
        seen.add(t)
        out.append(t)
    return out


def parse_opencode(text: str) -> list:
    """opencode free candidates — ids containing 'free' (case-insensitive,
    matching chains.sh's `grep -i free` recipe)."""
    return _catalog_tokens(text, lambda t: "free" in t.lower())


def parse_kilo(text: str) -> list:
    """kilo free candidates — ids containing ':free' (the exact suffix, never
    a bare 'free' anywhere in the name)."""
    return _catalog_tokens(text, lambda t: ":free" in t)


def normalize_opencode(name: str) -> str:
    return f"opencode:{name}"


def normalize_kilo(name: str) -> str:
    # chains-sh token shape: kilo:kilo/<path>:free. The catalog id already
    # carries the '<path>:free' part (and may itself start with 'kilo/' —
    # strip that so the prefix is never doubled).
    if name.startswith("kilo/"):
        name = name[len("kilo/"):]
    return f"kilo:kilo/{name}"


def parse_chains(text: str):
    """Return ({var: (line_index, full_line, tokens)}, {var: (idx, line)})
    for the tail and head variables. An assignment must appear exactly once;
    anything else is a layout the script refuses to guess at."""
    tail = {}
    head = {}
    for i, line in enumerate(text.splitlines()):
        m = ASSIGN_RE.match(line)
        if not m:
            continue
        var, value = m.group(1), m.group(2)
        if var in TAIL_VARS:
            if var in tail:
                raise RuntimeError(f"chains.sh assigns {var} more than once — refusing")
            tail[var] = (i, line, value.split())
        elif var in HEAD_VARS:
            head[var] = (i, line)
    missing = [v for v in TAIL_VARS if v not in tail] + [v for v in HEAD_VARS if v not in head]
    if missing:
        raise RuntimeError(f"chains.sh missing expected assignments: {', '.join(missing)}")
    return tail, head


def head_text(lines: list, tail: dict) -> str:
    """Every line EXCEPT the three tail assignment lines — the byte-exact
    region the splice must never alter (ranked comments + VERIFIERS/BUILDERS)."""
    tail_idx = {info[0] for info in tail.values()}
    return "\n".join(l for i, l in enumerate(lines) if i not in tail_idx)


def merge_tail(old_tokens: list, candidates: list, reserved: set) -> tuple:
    """Keep the current order for surviving tokens, append new candidates at
    the end, drop removed ones. `reserved` = tokens already present in the
    ranked HEAD (never duplicated into the tail)."""
    old_set = set(old_tokens)
    cand_set = set(candidates)
    added = [t for t in candidates if t not in old_set and t not in reserved]
    removed = [t for t in old_tokens if t not in cand_set]
    removed_set = set(removed)
    kept = [t for t in old_tokens if t not in removed_set]
    return kept + added, added, removed


def splice(lines: list, tail: dict, new_values: dict) -> list:
    """Exact-string splice: replace each tail assignment line, byte-for-byte,
    leaving every other line untouched. Asserts the HEAD region is
    byte-identical afterwards — the invaryiance the script errors out over."""
    before_head = head_text(lines, tail)
    out = list(lines)
    for var, (idx, old_line, _old_tokens) in tail.items():
        new_line = f'{var}="{new_values[var]}"'
        if out[idx] != old_line:
            raise RuntimeError(f"splice refused: line {idx} no longer matches the parsed {var} assignment")
        out[idx] = new_line
    after_head = head_text(out, tail)
    if before_head != after_head:
        raise RuntimeError("splice refused: the ranked HEAD region would change")
    for var in HEAD_VARS:
        i, old_line = _find_head_line(lines, var)
        if out[i] != old_line:
            raise RuntimeError(f"splice refused: HEAD variable {var} would change")
    return out


def _find_head_line(lines: list, var: str):
    for i, line in enumerate(lines):
        m = ASSIGN_RE.match(line)
        if m and m.group(1) == var:
            return i, line
    raise RuntimeError(f"HEAD variable {var} not found")


def write_state(result: dict) -> None:
    p = state_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    record = {"lastRun": datetime.now(timezone.utc).isoformat(), **result}
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, p)


def assert_safe_tokens(new_values: dict) -> None:
    """Tokens are vendor-controlled catalog ids, but chains.sh is SOURCED by
    lane.sh before every brief — a token carrying a shell metacharacter must
    never reach the splice (command-substitution hazard at source time)."""
    for var, value in new_values.items():
        for tok in value.split():
            if not TOKEN_RE.match(tok):
                raise RuntimeError(
                    f"refusing to splice {var}: token {tok!r} carries characters "
                    "outside [A-Za-z0-9._/:-] (chains.sh is sourced by lane.sh)"
                )


def main() -> int:
    ap = argparse.ArgumentParser(description="Weekly free/promo catalog refresh for chains.sh (AI-432)")
    ap.add_argument("--chains", default=str(default_chains_path()), help="chains.sh path (default: the repo file)")
    ap.add_argument("--opencode-file", help="read the opencode catalog from this file instead of running the CLI")
    ap.add_argument("--kilo-file", help="read the kilo catalog from this file instead of running the CLI")
    ap.add_argument("--dump-tokens", action="store_true", help="print normalized candidate tokens as JSON and exit")
    ap.add_argument("--dry-run", action="store_true", help="compute and print the diff; write nothing")
    args = ap.parse_args()

    oc_text = Path(args.opencode_file).read_text(encoding="utf-8") if args.opencode_file else run_catalog("opencode")
    kilo_text = Path(args.kilo_file).read_text(encoding="utf-8") if args.kilo_file else run_catalog("kilo")

    oc_tokens = _dedupe([normalize_opencode(n) for n in parse_opencode(oc_text)])
    kilo_tokens = _dedupe([normalize_kilo(n) for n in parse_kilo(kilo_text)])

    if args.dump_tokens:
        print(json.dumps({"opencode": oc_tokens, "kilo": kilo_tokens}, indent=2))
        return 0

    chains = Path(args.chains)
    text = chains.read_text(encoding="utf-8")
    lines = text.splitlines()
    tail, head = parse_chains(text)

    # Tokens already ranked in the HEAD (VERIFIERS/BUILDERS + comments) are
    # reserved — never duplicated into the tail. KILO_DISCOVER stays a curated
    # manual list (chains.sh 2026-10-08 note): its current tokens are reserved
    # too, so catalog churn can neither add them into KILO nor wipe them.
    tail_idx = {info[0] for info in tail.values()}
    head_blob = "\n".join(l for i, l in enumerate(lines) if i not in tail_idx)
    reserved = set(head_blob.split()) | set(tail["KILO_DISCOVER"][2])
    per_var_candidates = {
        "OPENCODE_FREE": oc_tokens,
        "KILO": kilo_tokens,
        "KILO_DISCOVER": list(tail["KILO_DISCOVER"][2]),
    }
    new_values = {}
    added_all, removed_all = [], []
    for var in TAIL_VARS:
        _idx, _line, old_tokens = tail[var]
        merged, added, removed = merge_tail(old_tokens, per_var_candidates[var], reserved)
        new_values[var] = " ".join(merged)
        added_all += [(var, t) for t in added]
        removed_all += [(var, t) for t in removed]

    drift = bool(added_all or removed_all)
    assert_safe_tokens(new_values)

    if not drift:
        if not args.dry_run:
            write_state({"drift": False, "added": [], "removed": [], "chainsWritten": False,
                         "tail": {v: len(tail[v][2]) for v in TAIL_VARS}})
        print(f"promo-catalog-refresh: no drift "
              f"({len(tail['OPENCODE_FREE'][2])} opencode + {len(tail['KILO'][2])} kilo tail tokens) — chains.sh untouched")
        return 0

    new_lines = splice(lines, tail, new_values)
    new_text = "\n".join(new_lines)
    # Preserve a trailing newline exactly as the file had one.
    if text.endswith("\n") and not new_text.endswith("\n"):
        new_text += "\n"

    if args.dry_run:
        print(f"promo-catalog-refresh: WOULD rewrite {chains} (+{len(added_all)}/-{len(removed_all)})")
        for var, t in added_all:
            print(f"  + {var}: {t}")
        for var, t in removed_all:
            print(f"  - {var}: {t}")
        return 0

    # Final guard before the only write this script may ever make to the repo:
    # the HEAD region must be byte-identical between old and new text.
    if head_text(lines, tail) != head_text(new_lines, tail):
        raise RuntimeError("write refused: the ranked HEAD region would change")
    chains.write_text(new_text, encoding="utf-8", newline="\n")
    write_state({
        "drift": True,
        "chainsWritten": True,
        "chains": str(chains),
        "added": [{"var": v, "token": t} for v, t in added_all],
        "removed": [{"var": v, "token": t} for v, t in removed_all],
        "tail": {v: len(new_values[v].split()) for v in TAIL_VARS},
    })
    print(f"promo-catalog-refresh: drift — +{len(added_all)}/-{len(removed_all)} tail tokens; chains.sh rewritten")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 — a refresh failure must never traceback-spam the runner
        print(f"promo-catalog-refresh: ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
