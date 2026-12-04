#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# Lane HALT-terminal + resume harness (2026-11-09 verifier). Two hazards of the self-registration change:
#   1. a run that HALTs on a FAIL verdict (exit 3, "the queue stops here for the orchestrator") left its record
#      `healthy` with a dead pid, so the lane-silence-watchdog would relaunch it up to 3 times, re-running the
#      failing queue each time. HALT must mark the record terminal (state done, outcome halted);
#   2. a watchdog relaunch re-ran the WHOLE queue from brief 1 (re-editing landed code, overwriting PASSed REPORT
#      files). A run started with LANE_RESUME=1 (launch-lane.ps1 -Resume) skips the briefs that already ENDed
#      without a FAIL verdict; a start without it never skips; QUEUE DONE clears the list.
# Covers lane.sh AND lane-v2.sh end to end (HALT then resume), the resume-list functions directly, and the ps1
# command line. Scratch PA_HOME / lock dirs only.  Usage (repo root): bash pa/scripts/free-stack/test-lane-resume.sh
_REPO_DERIVED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="${REPO:-$(cygpath -m "$_REPO_DERIVED" 2>/dev/null || printf '%s' "$_REPO_DERIVED")}"
SCR="$REPO/scratch/lanersm-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/briefs" "$SCR/qlocks"
export PA_HOME="$SCR/home"
export PA_MODEL_VERDICT_DIR="$SCR/verdicts"; mkdir -p "$PA_MODEL_VERDICT_DIR"
export LANE_QUEUE_LOCK_DIR="$SCR/qlocks"
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH LANE_LABEL LANE_TASK_ID LANE_REGISTER LANE_RESUME FAIL_BRIEF
REG="$PA_HOME/lane-launches.json"
PASS=0
fail() { echo "FAIL: $1"; echo "(scratch left at $SCR)"; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }
field() { node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=r[process.argv[2]];for(const k of process.argv[3].split("."))v=v==null?v:v[k];process.stdout.write(v==null?"":String(v))' "$REG" "$1" "$2" 2>/dev/null; }

# fake CLI: PROBE_OK, then FAIL for the brief named in FAIL_BRIEF (matched against the prompt), PASS otherwise
cat > "$SCR/fakebin/kgzclaude.cmd" <<'EOT'
@echo off
echo PROBE_OK
ping -n 2 127.0.0.1 >nul
if not defined FAIL_BRIEF goto pass
echo %* | findstr /C:"%FAIL_BRIEF%" >nul
if not errorlevel 1 goto fail
:pass
echo VERDICT: PASS
goto :eof
:fail
echo VERDICT: FAIL
EOT
cp "$SCR/fakebin/kgzclaude.cmd" "$SCR/fakebin/kgqclaude.cmd"
printf 'noop brief\n' > "$SCR/briefs/zz-rs1.md"; printf 'noop brief\n' > "$SCR/briefs/zz-rs2.md"
printf 'BUILDERS="kgzclaude:x kgqclaude:x"\nVERIFIERS="kgzclaude:x kgqclaude:x"\n' > "$SCR/chains.sh"
printf 'zz-rs1\nzz-rs2\n' > "$SCR/queue.txt"
FAKEBIN=$(cd "$SCR/fakebin" && pwd)

# run_lane <script> <logs-dir-name> [KEY=VALUE env...]  (foreground; returns the lane rc)
run_lane() {
  local s="$1" logs="$2"; shift 2
  ( export PATH="$FAKEBIN:$PATH"; for kv in "$@"; do export "$kv"; done
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/$logs" LANE_CHAINS="$SCR/chains.sh" \
      LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/$s" "$SCR/queue.txt" >"$SCR/$logs.out" 2>&1 )
}

# ---- A: the resume-list functions, directly (fast) --------------------------------------------------
fn() { # fn <LANE_RESUME value|-> <script-body>   -> runs in a fresh bash that sources lane-register.sh
  ( BRIEFS="$SCR/briefs" QPATH="${FN_Q:-$SCR/queue.txt}" STATUS=/dev/null; [ "$1" = "-" ] || export LANE_RESUME="$1"
    . "$REPO/pa/scripts/free-stack/lane-register.sh"; eval "$2" )
}
RF="$PA_HOME/lane-resume/briefs-queue.txt"
fn - 'lane_resume_init x; lane_resume_mark zz-rs1; lane_resume_mark zz-rs2'
[ "$(head -n 1 "$RF" | tr -d '\r')" = "queue=$SCR/queue.txt" ] || fail "A1: resume file header is '$(head -n 1 "$RF")'"
[ "$(fn 1 'lane_resume_init x; lane_resume_skip zz-rs1 && echo skip1; lane_resume_skip zz-rs2 && echo skip2; lane_resume_skip zz-rs3 && echo skip3' | tr '\n' ' ')" = "skip1 skip2 " ] \
  || fail "A2: LANE_RESUME=1 must skip exactly the marked briefs"
[ "$(fn - 'lane_resume_init x; lane_resume_skip zz-rs1 && echo skip1' )" = "" ] || fail "A3: a start WITHOUT LANE_RESUME=1 must never skip"
[ "$(wc -l < "$RF" | tr -d ' ')" = 1 ] || fail "A4: a fresh (non-resume) start must reset the list to the header only"
fn - 'lane_resume_init x; lane_resume_mark zz-rs1'
[ "$(FN_Q="$SCR/other-queue.txt" fn 1 'lane_resume_init x; lane_resume_skip zz-rs1 && echo skip1')" = "" ] || fail "A5: a list from a DIFFERENT queue must not be applied"
fn - 'lane_resume_init x; lane_resume_mark zz-rs1; lane_register_done halted'
[ -f "$RF" ] || fail "A6: a HALT must keep the resume list (manual LANE_RESUME=1 continue after the fix)"
fn - 'lane_resume_init x; lane_resume_mark zz-rs1; lane_register_done'
[ ! -f "$RF" ] || fail "A7: QUEUE DONE must remove the resume list"
ok "resume list: marks round-trip, fresh start resets, other queue ignored, HALT keeps, QUEUE DONE clears"

# ---- B: launch-lane.ps1 -Resume -> LANE_RESUME=1 in the lane's environment ----------------------------
PS="$(command -v powershell.exe || true)"
if [ -n "$PS" ]; then
  P="$(cygpath -w "$REPO/pa/scripts/free-stack/launch-lane.ps1")"
  C1="$("$PS" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$P" -Briefs D:/x/b -Queue D:/x/q.txt -Label wp-t -Resume -LogDir D:/x/logs -PrintCmdOnly 2>&1 | tr -d '\r')"
  case "$C1" in *"LANE_RESUME='1'"*) ;; *) fail "B1: -Resume does not export LANE_RESUME=1 ($C1)";; esac
  case "$C1" in *"LANE_LOG_DIR='D:/x/logs'"*) ;; *) fail "B2: -LogDir not honoured ($C1)";; esac
  C2="$("$PS" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$P" -Briefs D:/x/b -Queue D:/x/q.txt -Label wp-t -PrintCmdOnly 2>&1 | tr -d '\r')"
  case "$C2" in *LANE_RESUME*) fail "B3: a plain launch must NOT export LANE_RESUME ($C2)";; esac
  ok "launch-lane.ps1: -Resume exports LANE_RESUME=1; a plain launch does not"
else
  echo "skip - powershell.exe not found (ps1 command-build check)"
fi

# ---- C: end to end per runner: HALT -> terminal; a LANE_RESUME=1 rerun skips the completed brief -------
for LANE in lane.sh lane-v2.sh; do
  tag="${LANE%.sh}"; L="rs-$tag"; rm -f "$REG"
  run_lane "$LANE" "A-$tag" LANE_LABEL=$L FAIL_BRIEF=zz-rs2; rc=$?
  [ $rc -eq 3 ] || fail "$LANE C1: the failing brief did not HALT the queue (rc $rc)"
  grep -qa "HALT zz-rs2" "$SCR/A-$tag/lane.status" || fail "$LANE C2: no HALT line"
  [ "$(field "$L" state)" = done ] || fail "$LANE C3: a HALTed run's record is '$(field "$L" state)' (want done: the watchdog must not relaunch a deliberate stop)"
  [ "$(field "$L" outcome)" = halted ] || fail "$LANE C4: outcome is '$(field "$L" outcome)' (want halted)"
  grep -qa "START zz-rs1" "$SCR/A-$tag/lane.status" || fail "$LANE C5: setup: brief 1 did not run"
  ok "$LANE: a HALT marks the record terminal (done/halted), never left healthy for a relaunch loop"

  run_lane "$LANE" "B-$tag" LANE_LABEL=$L LANE_RESUME=1; rc=$?
  [ $rc -eq 0 ] || fail "$LANE C6: the resumed run failed (rc $rc)"
  grep -qa "RESUME-SKIP zz-rs1" "$SCR/B-$tag/lane.status" || fail "$LANE C7: no RESUME-SKIP line for the completed brief"
  grep -qa "START zz-rs1" "$SCR/B-$tag/lane.status" && fail "$LANE C8: the resumed run RE-RAN the completed brief"
  grep -qa "START zz-rs2" "$SCR/B-$tag/lane.status" || fail "$LANE C9: the resumed run did not run the remaining brief"
  grep -qa "QUEUE DONE" "$SCR/B-$tag/lane.status" || fail "$LANE C10: the resumed run did not finish"
  [ ! -f "$PA_HOME/lane-resume/$L.txt" ] || fail "$LANE C11: QUEUE DONE left the resume list behind"
  ok "$LANE: LANE_RESUME=1 skips the brief that already ENDed, runs the rest, and clears the list at QUEUE DONE"
done

rm -rf "$SCR"
echo "# pass $PASS"
