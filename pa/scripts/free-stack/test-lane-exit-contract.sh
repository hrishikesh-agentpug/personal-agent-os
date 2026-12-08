#!/usr/bin/env bash
# Runner-exit contract tests (P2 silent-exit fix, 2026-11-12 MV1 incident).
# Incident: the MV1 queue file's final line had NO trailing newline; bash `while read` drops a
# final unterminated line, the runner's loop body never ran, and it printed QUEUE DONE ~1 s
# after launch with no START, no REPORT and exit 0 — the job sat "still building" for ~7 h.
# Contract under test (both lane.sh and lane-v2.sh):
#   C1  brief executes + declared REPORT written -> QUEUE DONE, exit 0
#   C2  brief executes but NO REPORT file -> QUEUE FAILED, exit non-zero, no QUEUE DONE
#   C3  queue's final line lacks a trailing newline -> the brief STILL executes (root-cause fix)
#   C4  empty queue file -> FATAL line, exit non-zero, no QUEUE DONE
#   C5  queue file missing -> FATAL line, exit non-zero, no QUEUE DONE
#   C6  every brief RESUME-SKIPped -> QUEUE DONE, exit 0 (legit relaunch; exempt from the check)
#   C8  a .md-suffixed queue line resolves (lane.sh): brief runs, REPORT written, QUEUE DONE
#   C9  a .md-suffixed queue line resolves (lane-v2.sh): same contract as C8
# Runs the REAL runners with a fake `pa` first on PATH: `pa hop` answers the probe instantly
# (PROBE_OK), writes the run log with a final VERDICT: PASS, and — when FAKE_WRITE_REPORT=1 —
# writes the brief's declared REPORT file. Everything is hermetic: scratch PA_HOME, scratch
# queue-lock dir, LANE_REGISTER=0, scratch verdict dir. Runtime ~3 min (the runners sleep 30 s
# after each queued brief; that sleep has no env knob).
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="$(cygpath -m "$REPO" 2>/dev/null || printf '%s' "$REPO")"
BASE="$REPO/scratch/lane-exit-test-$$-$(date +%s)"
rm -rf "$BASE" 2>/dev/null || true
mkdir -p "$BASE/bin" "$BASE/pahome" "$BASE/verdicts" || exit 1
cleanup() { rm -rf "$BASE" 2>/dev/null || true; }
trap cleanup EXIT
fail() { echo "FAIL: $1"; exit 1; }
LANE1="$REPO/pa/scripts/free-stack/lane.sh"
LANE2="$REPO/pa/scripts/free-stack/lane-v2.sh"
# MSYS form for the PATH prepend: a `D:/...` PATH entry splits at the colon in Git Bash, so the
# fake `pa` would silently lose to the real one (pa/scripts CLAUDE.md gotcha; cost this test a
# full red run before it was caught).
BIN_U="$(cygpath -u "$BASE/bin" 2>/dev/null || printf '%s' "$BASE/bin")"
[ -f "$LANE1" ] || fail "0: lane.sh missing"
[ -f "$LANE2" ] || fail "0: lane-v2.sh missing"

# --- fake pa (the no-op worker) -----------------------------------------------------------
cat > "$BASE/bin/pa" <<'FAKE'
#!/usr/bin/env bash
# fake pa for the lane exit-contract tests: `hop` => instant probe/run answers; every other
# subcommand exits 0 silently (admit/model-cap/claim are all fail-open in the runner).
args=("$@")
[ "${1:-}" = "hop" ] || exit 0
n=${#args[@]}; log=""; i=0
while [ $i -lt $((n-1)) ]; do [ "${args[$i]}" = "--log" ] && log="${args[$((i+1))]}"; i=$((i+1)); done
prompt="${args[$((n-1))]}"
case "$prompt" in
  "Reply with exactly: PROBE_OK")
    [ -n "$log" ] && printf 'PROBE_OK\n' > "$log"
    exit 0;;
esac
bf="$(printf '%s' "$prompt" | sed -nE 's/^Read (.*)\.md and execute it exactly\. .*/\1.md/p')"
[ -n "$log" ] && printf 'Work done.\n\nVERDICT: PASS\n' > "$log"
if [ "${FAKE_WRITE_REPORT:-1}" = "1" ] && [ -n "$bf" ] && [ -f "$bf" ]; then
  # Same rule the runner uses: the brief declares its REPORT path as a BACKTICKED token
  # (`[^`]*-REPORT.md`) — a space-excluding class truncates at "Personal Assistant".
  rpt="$(grep -oE '`[^`]*-REPORT\.md`' "$bf" 2>/dev/null | tr -d '`' | grep '/' | tail -n 1)"
  [ -z "$rpt" ] && rpt="$(grep -oE '`[^`]*-REPORT\.md`' "$bf" 2>/dev/null | tr -d '`' | tail -n 1)"
  case "$rpt" in /*|[A-Za-z]:*) ;; *) rpt="$REPO/$rpt";; esac
  if [ -n "$rpt" ]; then mkdir -p "$(dirname "$rpt")" 2>/dev/null; printf 'fixture report\n' > "$rpt"; fi
fi
exit 0
FAKE
chmod +x "$BASE/bin/pa" || fail "0a: chmod fake pa"

# --- fixture helpers ----------------------------------------------------------------------
mkcase() { # $1 = case name, $2 = brief name -> echoes the case dir; brief declares an ABSOLUTE REPORT path
  local d="$BASE/$1"; mkdir -p "$d/briefs" "$d/reports" "$d/logs"
  printf '# %s fixture brief\n\nWrite `%s/reports/%s-REPORT.md` when the work is done.\n' \
    "$2" "$d" "$2" > "$d/briefs/$2.md"
  printf 'BUILDERS="opencode:fake/model-1"\nVERIFIERS="opencode:fake/model-1"\n' > "$d/chains.sh"
  printf '%s\n' "$d"
}
run_lane() { # $1 = runner, $2 = case dir -> prints the runner's exit code
  local runner="$1" d="$2"
  (
    cd "$REPO" || exit 99
    export PATH="$BIN_U:$PATH"
    export PA_HOME="$BASE/pahome" PA_MODEL_VERDICT_DIR="$BASE/verdicts" FAKE_WRITE_REPORT="${FAKE_WRITE_REPORT:-1}"
    BRIEFS_DIR="$d/briefs" LANE_LOG_DIR="$d/logs" LANE_CHAINS="$d/chains.sh" \
      LANE_QUEUE_LOCK_DIR="$d" LANE_REGISTER=0 LANE_LABEL="$LCASE" \
      bash "$runner" "$d/queue.txt" >/dev/null 2>&1
  )
  echo $?
}
statline() { grep -aE "$2" "$1/logs/lane.status" 2>/dev/null; }

# C1 — happy path: brief executes, report written, QUEUE DONE, exit 0.
d=$(mkcase case1 B1); printf 'B1\n' > "$d/queue.txt"; LCASE=laneexit-c1
rc=$(run_lane "$LANE1" "$d")
[ "$rc" = "0" ] || fail "C1: exit $rc (want 0); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'START B1' >/dev/null || fail "C1: no START line"
statline "$d" 'QUEUE DONE' >/dev/null || fail "C1: no QUEUE DONE line"
[ -f "$d/reports/B1-REPORT.md" ] || fail "C1: report not written"
echo "C1: ok (START + QUEUE DONE + report, exit 0)"

# C2 — brief executes but produces NO report: loud failure, non-zero exit.
d=$(mkcase case2 B2); printf 'B2\n' > "$d/queue.txt"; LCASE=laneexit-c2
FAKE_WRITE_REPORT=0
rc=$(run_lane "$LANE1" "$d"); FAKE_WRITE_REPORT=1
[ "$rc" != "0" ] || fail "C2: exit 0 with no REPORT — silent success (the defect); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'QUEUE FAILED' >/dev/null || fail "C2: no QUEUE FAILED line"
statline "$d" 'QUEUE DONE' >/dev/null && fail "C2: QUEUE DONE printed despite the missing report"
statline "$d" 'START B2' >/dev/null || fail "C2: brief never executed (expected a run, not a skip)"
echo "C2: ok (QUEUE FAILED + non-zero exit, no QUEUE DONE)"

# C3 — the incident's root cause: queue's final line has NO trailing newline.
d=$(mkcase case3 B3); printf 'B3' > "$d/queue.txt"; LCASE=laneexit-c3
rc=$(run_lane "$LANE1" "$d")
[ "$rc" = "0" ] || fail "C3: exit $rc (want 0); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'START B3' >/dev/null || fail "C3: unterminated final queue line was DROPPED (silent-exit root cause); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'QUEUE DONE' >/dev/null || fail "C3: no QUEUE DONE line"
[ -f "$d/reports/B3-REPORT.md" ] || fail "C3: report not written for the unterminated-line brief"
echo "C3: ok (unterminated final queue line executed + reported)"

# C4 — empty queue file: loud FATAL, non-zero exit.
d=$(mkcase case4 B4); : > "$d/queue.txt"; LCASE=laneexit-c4
rc=$(run_lane "$LANE1" "$d")
[ "$rc" != "0" ] || fail "C4: exit 0 on an EMPTY queue — silent success (the defect)"
statline "$d" 'FATAL' >/dev/null || fail "C4: no FATAL line on the empty queue"
statline "$d" 'QUEUE DONE' >/dev/null && fail "C4: QUEUE DONE printed on an empty queue"
echo "C4: ok (empty queue => FATAL + non-zero)"

# C5 — queue file missing entirely: loud FATAL, non-zero exit.
d=$(mkcase case5 B5); LCASE=laneexit-c5; rm -f "$d/queue.txt"
rc=$(run_lane "$LANE1" "$d")
[ "$rc" != "0" ] || fail "C5: exit 0 with the queue file MISSING — silent success (the defect)"
statline "$d" 'FATAL' >/dev/null || fail "C5: no FATAL line with the queue file missing"
statline "$d" 'QUEUE DONE' >/dev/null && fail "C5: QUEUE DONE printed with the queue file missing"
echo "C5: ok (missing queue => FATAL + non-zero)"

# C6 — every brief RESUME-SKIPped (watchdog relaunch of a nearly-done run): exit 0, exempt.
d=$(mkcase case6 B6); printf 'B6\n' > "$d/queue.txt"; LCASE=briefs-queue
mkdir -p "$BASE/pahome/lane-resume"
printf 'queue=%s\nB6\n' "$d/queue.txt" > "$BASE/pahome/lane-resume/briefs-queue.txt"
( export PATH="$BIN_U:$PATH" PA_HOME="$BASE/pahome" PA_MODEL_VERDICT_DIR="$BASE/verdicts" LANE_RESUME=1 \
    FAKE_WRITE_REPORT=0 LANE_REGISTER=0 LANE_QUEUE_LOCK_DIR="$d" LANE_LABEL=briefs-queue;
  cd "$REPO" || exit 99
  BRIEFS_DIR="$d/briefs" LANE_LOG_DIR="$d/logs" LANE_CHAINS="$d/chains.sh" \
    bash "$LANE1" "$d/queue.txt" >/dev/null 2>&1 )
rc=$?
[ "$rc" = "0" ] || fail "C6: exit $rc (want 0) on an all-resume-skipped relaunch; status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'RESUME-SKIP B6' >/dev/null || fail "C6: no RESUME-SKIP line"
statline "$d" 'QUEUE DONE' >/dev/null || fail "C6: no QUEUE DONE on the all-skipped relaunch"
echo "C6: ok (all-resume-skipped relaunch stays exit 0)"

# C7 — the contract holds through lane-v2.sh too (twin runner): C1/C2/C3 shapes.
d=$(mkcase case7 V7); printf 'V7\n' > "$d/queue.txt"; LCASE=laneexit-c7
rc=$(run_lane "$LANE2" "$d")
[ "$rc" = "0" ] || fail "C7 (v2 C1): exit $rc (want 0); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'QUEUE DONE' >/dev/null || fail "C7 (v2 C1): no QUEUE DONE"
[ -f "$d/reports/V7-REPORT.md" ] || fail "C7 (v2 C1): report not written"
echo "C7a: ok (lane-v2 happy path)"
d=$(mkcase case8 V8); printf 'V8\n' > "$d/queue.txt"; LCASE=laneexit-c8
FAKE_WRITE_REPORT=0
rc=$(run_lane "$LANE2" "$d"); FAKE_WRITE_REPORT=1
[ "$rc" != "0" ] || fail "C7 (v2 C2): exit 0 with no REPORT — silent success in lane-v2"
statline "$d" 'QUEUE FAILED' >/dev/null || fail "C7 (v2 C2): no QUEUE FAILED line"
statline "$d" 'QUEUE DONE' >/dev/null && fail "C7 (v2 C2): QUEUE DONE printed despite missing report"
echo "C7b: ok (lane-v2 missing-report loud failure)"
d=$(mkcase case9 V9); printf 'V9' > "$d/queue.txt"; LCASE=laneexit-c9
rc=$(run_lane "$LANE2" "$d")
[ "$rc" = "0" ] || fail "C7 (v2 C3): exit $rc (want 0); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'START V9' >/dev/null || fail "C7 (v2 C3): unterminated final queue line DROPPED in lane-v2"
[ -f "$d/reports/V9-REPORT.md" ] || fail "C7 (v2 C3): report not written (lane-v2)"
echo "C7c: ok (lane-v2 unterminated final line)"

# C8 — a queue line written with the brief's .md ending still resolves (2026-12-07: every brief
# ran and every REPORT was written, yet the run ended QUEUE FAILED brief-file-missing).
d=$(mkcase case10 B10); printf 'B10.md\n' > "$d/queue.txt"; LCASE=laneexit-c10
rc=$(run_lane "$LANE1" "$d")
[ "$rc" = "0" ] || fail "C8: exit $rc (want 0); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'START B10' >/dev/null || fail "C8: no START line"
statline "$d" 'QUEUE FAILED' >/dev/null && fail "C8: QUEUE FAILED on a .md-suffixed queue line"
statline "$d" 'QUEUE DONE' >/dev/null || fail "C8: no QUEUE DONE line"
[ -f "$d/reports/B10-REPORT.md" ] || fail "C8: report not written"
echo "C8: ok (.md-suffixed queue line resolves)"

# C9 — the same contract through lane-v2.sh (twin runner).
d=$(mkcase case11 V11); printf 'V11.md\n' > "$d/queue.txt"; LCASE=laneexit-c11
rc=$(run_lane "$LANE2" "$d")
[ "$rc" = "0" ] || fail "C9: exit $rc (want 0); status: $(cat "$d/logs/lane.status" 2>/dev/null)"
statline "$d" 'START V11' >/dev/null || fail "C9: no START line"
statline "$d" 'QUEUE FAILED' >/dev/null && fail "C9: QUEUE FAILED on a .md-suffixed queue line (lane-v2)"
statline "$d" 'QUEUE DONE' >/dev/null || fail "C9: no QUEUE DONE line (lane-v2)"
[ -f "$d/reports/V11-REPORT.md" ] || fail "C9: report not written (lane-v2)"
echo "C9: ok (.md-suffixed queue line resolves in lane-v2)"

echo "ALL TESTS PASSED"
exit 0
