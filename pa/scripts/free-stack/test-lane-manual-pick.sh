#!/usr/bin/env bash
# test-lane-manual-pick.sh — MANUAL-ONLY runners + per-brief/env pick (Z2, operator
# directive 2026-11-25). Self-contained: STUB zclaude/opencode CLIs on a temp
# PATH (each records its invocations and writes the brief's declared REPORT ending
# VERDICT: PASS), a LANE_CHAINS fixture whose BUILDERS lists the manual-only
# zclaude:glm-5.3-flash FIRST, and a fresh temp PA_HOME/BRIEFS_DIR per case.
#
# Usage: bash pa/scripts/free-stack/test-lane-manual-pick.sh [<path-to-lane.sh>]
#   lane.sh defaults to the trunk sibling of this script; pass another lane.sh (e.g. a
#   base-sha worktree copy) to prove the cases FAIL without the manual-pick feature.
#
# Cases:
#   (i)    no pick            -> zclaude never invoked; opencode takes the brief;
#                                status carries the manual-only SKIP line
#   (ii)   `Runner: zclaude`  -> zclaude invoked (probe+run) and only it
#   (iii)  LANE_PICK=zclaude, no Runner line -> zclaude (source=env)
#   (iv)   `Runner: opencode` + LANE_PICK=zclaude -> opencode (brief wins)
#   (v)    `Runner: zclaude`, stub fails its run -> ESCALATE line naming the pick;
#                                opencode NOT invoked (no automatic fallback)
#   (vi)   `Runner: nosuchcli` -> `PICK ... unknown runner` + ESCALATE; nothing invoked
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
LANE="${1:-$HERE/lane.sh}"
REPO_ROOT="$(cd "$(dirname "$LANE")/../../.." && pwd)"   # PA_REPO_ROOT for the lane under test
fails=0
TMP="$(mktemp -d /tmp/z2-lanepick.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
STUBBIN="$TMP/bin"; mkdir -p "$STUBBIN"

# --- stub CLIs ---------------------------------------------------------------
# Both stubs parse the lane's prompt ("Read <brief>.md and execute it exactly."),
# resolve the brief's backticked REPORT path and write it (so the lane's
# declared-report check passes). Probes ("Reply with exactly: PROBE_OK") answer
# PROBE_OK and never record, so the record holds REAL runs only (a failed run
# records `<cli> run-FAILED` — case (v)'s no-fallback check reads it).
# STUB_FAIL=1 makes a stub fail its RUN (probe still passes) without writing any report.
cat > "$STUBBIN/_stub_report" <<'EOF'
#!/usr/bin/env bash
brief="$(printf '%s\n' "$1" | sed -nE 's/^Read (.*) and execute it exactly\..*/\1/p')"
[ -n "$brief" ] && [ -f "$brief" ] || exit 0
rpt="$(grep -oE '`[^`]*-REPORT\.md`' "$brief" | tr -d '`' | tail -n 1)"
[ -n "$rpt" ] || exit 0
mkdir -p "$(dirname "$rpt")"
printf 'stub report\nVERDICT: PASS\n' > "$rpt"
EOF
cat > "$STUBBIN/zclaude" <<'EOF'
#!/usr/bin/env bash
# stub zclaude — argv: -p <msg> --model sonnet --dangerously-skip-permissions
msg=""; prev=""
for a in "$@"; do [ "$prev" = "-p" ] && msg="$a"; prev="$a"; done
if [ "$msg" = "Reply with exactly: PROBE_OK" ]; then echo "PROBE_OK"; exit 0; fi
# A FAILED run must still record ("run-FAILED"): case (v)'s no-fallback assertion reads this
# file — an unrecorded failed run would make that check vacuous (it passed on the BASE lane,
# which HAS the fallback — found by the Z2 independent verify, 2026-11-25).
if [ -n "${STUB_FAIL:-}" ]; then echo "zclaude run-FAILED" >> "${STUB_RECORD:?}"; echo "stub zclaude simulated hard failure (not a rate limit)"; exit 1; fi
echo "zclaude run" >> "${STUB_RECORD:?}"
"${0%/*}/_stub_report" "$msg"
echo "VERDICT: PASS"
EOF
cat > "$STUBBIN/opencode" <<'EOF'
#!/usr/bin/env bash
# stub opencode — argv: run --auto -m <model> <msg>
msg="${*: -1}"
if [ "$msg" = "Reply with exactly: PROBE_OK" ]; then echo "PROBE_OK"; exit 0; fi
if [ -n "${STUB_FAIL:-}" ]; then echo "opencode run-FAILED" >> "${STUB_RECORD:?}"; echo "stub opencode simulated hard failure (not a rate limit)"; exit 1; fi
echo "opencode run" >> "${STUB_RECORD:?}"
"${0%/*}/_stub_report" "$msg"
echo "VERDICT: PASS"
EOF
chmod +x "$STUBBIN/zclaude" "$STUBBIN/opencode" "$STUBBIN/_stub_report"

# --- LANE_CHAINS fixture: the manual-only token FIRST, exactly as the brief pins ---
cat > "$TMP/chains-fixture.sh" <<'EOF'
# test fixture (test-lane-manual-pick.sh): zclaude heads the chains, MANUAL_ONLY set present
VERIFIERS="zclaude:glm-5.3-flash opencode:opencode/stub-free"
BUILDERS="zclaude:glm-5.3-flash opencode:opencode/stub-free"
MANUAL_ONLY="zclaude:glm-5.3-flash"
EOF

expect() { # $1 description, $2 grep -E pattern, $3 file
  if grep -qE -- "$2" "$3" 2>/dev/null; then printf 'ok   - %s\n' "$1"
  else printf 'FAIL - %s (pattern not found: %s)\n' "$1" "$2"; fails=$((fails + 1)); fi
}
expect_absent() { # $1 description, $2 grep -E pattern, $3 file
  if grep -qE -- "$2" "$3" 2>/dev/null; then printf 'FAIL - %s (pattern present, must be absent: %s)\n' "$1" "$2"; fails=$((fails + 1))
  else printf 'ok   - %s\n' "$1"; fi
}

write_brief() { # $1 name, $2 Runner line ('' = none), $3 declare REPORT (1/0)
  {
    [ -n "$2" ] && printf '%s\n' "$2"
    printf 'Do the stub work for %s.\n' "$1"
    [ "$3" = "1" ] && printf 'Write the declared REPORT to `%s/%s-REPORT.md` ending with VERDICT: PASS.\n' "$CASE_DIR/reports" "$1"
    true
  } > "$CASE_DIR/briefs/$1.md"
}

run_lane() { # $1 queue file; uses CASE_DIR/CASE_LANE_PICK/CASE_STUB_FAIL
  (
    export PATH="$STUBBIN:/bin:/usr/bin"
    export STUB_RECORD="$CASE_DIR/invocations.txt"
    export PA_REPO_ROOT="$REPO_ROOT"
    export PA_HOME="$CASE_DIR/home"
    export LANE_LOG_DIR="$CASE_DIR/logs"
    export BRIEFS_DIR="$CASE_DIR/briefs"
    export LANE_CHAINS="$TMP/chains-fixture.sh"
    unset LANE_PICK STUB_FAIL
    [ -n "${CASE_LANE_PICK:-}" ] && export LANE_PICK="$CASE_LANE_PICK"
    [ -n "${CASE_STUB_FAIL:-}" ] && export STUB_FAIL="$CASE_STUB_FAIL"
    bash "$LANE" "$1"
  ) > "$CASE_DIR/lane-stdout.log" 2>&1
  printf '%s\n' "$?" > "$CASE_DIR/lane-rc.txt"
}

case_init() { # $1 case label
  CASE_DIR="$TMP/$1"; mkdir -p "$CASE_DIR/briefs" "$CASE_DIR/home" "$CASE_DIR/reports" "$CASE_DIR/logs"
  : > "$CASE_DIR/invocations.txt"
  CASE_LANE_PICK=""; CASE_STUB_FAIL=""
}

### (i) no pick: manual-only token filtered, opencode takes the brief
case_init i
write_brief mpb1 "" 1
printf 'mpb1\n' > "$CASE_DIR/queue"
run_lane "$CASE_DIR/queue"
S="$CASE_DIR/logs/lane.status"
expect "i: manual-only SKIP line"        "SKIP mpb1 \(zclaude glm-5\.3-flash\) — manual-only, not picked" "$S"
expect_absent "i: zclaude never invoked" "zclaude run" "$CASE_DIR/invocations.txt"
expect "i: opencode took the brief"      "START mpb1 \(opencode opencode/stub-free\)" "$S"
expect "i: opencode ENDed"               "END   mpb1 \(opencode opencode/stub-free\)" "$S"
expect "i: queue done"                   "QUEUE DONE" "$S"
expect "i: declared report written"      "VERDICT: PASS" "$CASE_DIR/reports/mpb1-REPORT.md"

### (ii) `Runner: zclaude`: exactly the picked token
case_init ii
write_brief mpb2 "Runner: zclaude" 1
printf 'mpb2\n' > "$CASE_DIR/queue"
run_lane "$CASE_DIR/queue"
S="$CASE_DIR/logs/lane.status"
expect "ii: PICK line from the brief"    "PICK mpb2 zclaude:glm-5\.3-flash \(source=brief\)" "$S"
expect "ii: zclaude ran"                 "zclaude run" "$CASE_DIR/invocations.txt"
expect "ii: zclaude START"               "START mpb2 \(zclaude glm-5\.3-flash\)" "$S"
expect "ii: zclaude END"                 "END   mpb2 \(zclaude glm-5\.3-flash\)" "$S"
expect_absent "ii: opencode not invoked" "opencode run" "$CASE_DIR/invocations.txt"
expect "ii: queue done"                  "QUEUE DONE" "$S"

### (iii) LANE_PICK=zclaude, brief has no Runner line
case_init iii
write_brief mpb3 "" 1
printf 'mpb3\n' > "$CASE_DIR/queue"
CASE_LANE_PICK="zclaude"
run_lane "$CASE_DIR/queue"
S="$CASE_DIR/logs/lane.status"
expect "iii: PICK line from env"         "PICK mpb3 zclaude:glm-5\.3-flash \(source=env\)" "$S"
expect "iii: zclaude ran"                "zclaude run" "$CASE_DIR/invocations.txt"
expect "iii: zclaude END"                "END   mpb3 \(zclaude glm-5\.3-flash\)" "$S"
expect_absent "iii: opencode not invoked" "opencode run" "$CASE_DIR/invocations.txt"
expect "iii: queue done"                 "QUEUE DONE" "$S"

### (iv) brief Runner line wins over LANE_PICK
case_init iv
write_brief mpb4 "Runner: opencode" 1
printf 'mpb4\n' > "$CASE_DIR/queue"
CASE_LANE_PICK="zclaude"
run_lane "$CASE_DIR/queue"
S="$CASE_DIR/logs/lane.status"
expect "iv: PICK line names the brief's pick" "PICK mpb4 opencode:opencode/stub-free \(source=brief\)" "$S"
expect "iv: opencode ran"                "opencode run" "$CASE_DIR/invocations.txt"
expect_absent "iv: zclaude never invoked (not even probed)" "zclaude" "$CASE_DIR/invocations.txt"
expect "iv: opencode END"                "END   mpb4 \(opencode opencode/stub-free\)" "$S"
expect "iv: queue done"                  "QUEUE DONE" "$S"

### (v) picked candidate fails its run: ESCALATE naming the pick, NO automatic fallback
case_init v
write_brief mpv5 "Runner: zclaude" 0    # no declared REPORT: the queue may end DONE
printf 'mpv5\n' > "$CASE_DIR/queue"
CASE_STUB_FAIL="1"
run_lane "$CASE_DIR/queue"
S="$CASE_DIR/logs/lane.status"
expect "v: PICK line"                    "PICK mpv5 zclaude:glm-5\.3-flash \(source=brief\)" "$S"
expect "v: ESCALATE names the pick"      "ESCALATE mpv5 — manual pick did not complete \(picked zclaude:glm-5\.3-flash" "$S"
expect_absent "v: no END for the brief"  "END   mpv5" "$S"
expect_absent "v: opencode NOT tried (no fallback)" "opencode run" "$CASE_DIR/invocations.txt"

### (vi) unknown runner: STOP-free unknown PICK line + ESCALATE, nothing invoked
case_init vi
write_brief mpb6 "Runner: nosuchcli" 0
printf 'mpb6\n' > "$CASE_DIR/queue"
run_lane "$CASE_DIR/queue"
S="$CASE_DIR/logs/lane.status"
expect "vi: unknown-runner PICK line"    "PICK mpb6 — unknown runner nosuchcli" "$S"
expect "vi: ESCALATE names the unknown pick" "ESCALATE mpb6 — manual pick did not complete \(unknown runner nosuchcli" "$S"
expect_absent "vi: neither stub invoked" "run$" "$CASE_DIR/invocations.txt"

printf '\n'
if [ "$fails" -eq 0 ]; then echo "ALL PASS ($LANE)"; exit 0
else echo "$fails CHECK(S) FAILED ($LANE)"; exit 1; fi
