#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# Lane honesty harness (audit-fix wave AF-13, 2026-11-10): "finished" lines only when true.
# Incident: lane-v2.sh posted "Building: X finished on the background lane." even when the step
# came back with a FAIL verdict (the Blocked line followed it), and closed EVERY run — escalated
# and file-skipped ones included — with "All queued background work has finished.". Pins:
#   F1 a passing brief posts its finished line AND the run closes with "All queued ...";
#   F2 a failing BUILD verdict posts Blocked, never "Building: ... finished", and HALTs (rc 3);
#   F3 a failing VERIFY verdict never posts "Verifying: ... check finished.";
#   F4 an escalated run posts Stuck and never claims "All queued background work has finished.";
#   F5 a file-locked skip posts Waiting and never claims "All queued ...", either.
# Covers lane-v2.sh (lane.sh is AF-14). Scratch PA_HOME / lock dirs only.
# Usage (repo root): REPO=<worktree> bash pa/scripts/free-stack/test-lane-finished-honesty.sh
# CASES="f3 f5" runs a subset (red-first evidence runs each case alone).
_REPO_DERIVED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="${REPO:-$(cygpath -m "$_REPO_DERIVED" 2>/dev/null || printf '%s' "$_REPO_DERIVED")}"
SCR="$REPO/scratch/lanefin-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/fakebin-stuck" "$SCR/briefs" "$SCR/qlocks"
export PA_HOME="$SCR/home"
export LANE_QUEUE_LOCK_DIR="$SCR/qlocks"
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH LANE_LABEL LANE_TASK_ID LANE_REGISTER FAIL_BRIEF FILELOCKWAIT
PASS=0
fail() { echo "FAIL: $1"; echo "(scratch left at $SCR)"; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }

# Fake telemetry writer (from test-lane-progress-post.sh): records argv per post.
# ensure_ascii=False + utf-8: the lane's plain-language sentences carry em dashes (U+2014);
# the harness greps the RAW bytes, so the log must hold them unescaped.
cat > "$SCR/fake_telemetry.py" <<'EOT'
import json, os, sys
with open(os.environ["FAKE_TEL_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(sys.argv[1:], ensure_ascii=False) + "\n")
if os.environ.get("FAKE_TEL_FAIL"):
    print(json.dumps({"ok": False, "error": "task vi-x is done; a background run's progress is accepted only while the task is running"}))
else:
    print(json.dumps({"ok": True}))
EOT
# Fake CLI (from test-lane-resume.sh): PROBE_OK, then FAIL for FAIL_BRIEF, PASS otherwise.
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
# F4's CLI: never PROBE_OK — every candidate probe fails, the run escalates.
cat > "$SCR/fakebin-stuck/kgzclaude.cmd" <<'EOT'
@echo off
ping -n 2 127.0.0.1 >nul
echo some ordinary candidate output
EOT
cp "$SCR/fakebin-stuck/kgzclaude.cmd" "$SCR/fakebin-stuck/kgqclaude.cmd"

printf 'noop brief\n' > "$SCR/briefs/zz-fin-pass.md"
printf 'noop brief\n' > "$SCR/briefs/zz-fin-fail.md"
printf 'noop brief\n' > "$SCR/briefs/zz-fin-verify.md"
printf 'noop brief\n' > "$SCR/briefs/zz-fin-esc.md"
printf 'noop brief\nFILES: %s/locked-target.txt\n' "$SCR" > "$SCR/briefs/zz-fin-skip.md"
printf 'BUILDERS="kgzclaude:x kgqclaude:x"\nVERIFIERS="kgzclaude:x kgqclaude:x"\n' > "$SCR/chains.sh"
printf 'zz-fin-pass\n' > "$SCR/q-fin-pass.txt"
printf 'zz-fin-fail\n' > "$SCR/q-fin-fail.txt"
printf 'zz-fin-verify\n' > "$SCR/q-fin-verify.txt"
printf 'zz-fin-esc\n' > "$SCR/q-fin-esc.txt"
printf 'zz-fin-skip\n' > "$SCR/q-fin-skip.txt"
FAKEBIN=$(cd "$SCR/fakebin" && pwd)
FAKEBIN_STUCK=$(cd "$SCR/fakebin-stuck" && pwd)

# run_lane <script> <logs-dir-name> <queue-file> [KEY=VALUE env...]  (from test-lane-progress-post.sh)
run_lane() {
  local s="$1" logs="$2" q="$3"; shift 3
  ( export PATH="$FAKEBIN:$PATH" LANE_TELEMETRY_SCRIPT="$SCR/fake_telemetry.py" FAKE_TEL_LOG="$SCR/$logs.tel"
    for kv in "$@"; do export "$kv"; done
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/$logs" LANE_CHAINS="$SCR/chains.sh" \
      LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/$s" "$q" >"$SCR/$logs.out" 2>&1 )
}

LANES="${LANES:-lane.sh lane-v2.sh}"
CASES="${CASES:-f1 f2 f3 f4 f5}"
for LANE in $LANES; do
  tag="${LANE%.sh}"
  for CASE in $CASES; do
    tel="$SCR/$CASE-$tag.tel"
    case "$CASE" in
      f1)
        run_lane "$LANE" "f1-$tag" "$SCR/q-fin-pass.txt" LANE_TASK_ID=vi-aaaaaaaaaaaa || fail "$LANE F1a: run failed"
        grep -qF "Building: zz fin pass finished on the background lane." "$tel" \
          || fail "$LANE F1b: a PASSing brief did not post its finished line"
        tail -n 1 "$tel" | grep -qF "All queued background work has finished." \
          || fail "$LANE F1c: the last post is not the finished line ($(tail -n 1 "$tel"))"
        ok "$LANE F1: a passing brief posts its finished line and the run closes with All queued ... finished."
        ;;
      f2)
        run_lane "$LANE" "f2-$tag" "$SCR/q-fin-fail.txt" LANE_TASK_ID=vi-aaaaaaaaaaaa FAIL_BRIEF=zz-fin-fail; rc=$?
        [ "$rc" -eq 3 ] || fail "$LANE F2a: a FAIL verdict did not HALT the queue (rc $rc)"
        grep -qF "Blocked: zz fin fail came back with a failing verdict — the background queue stopped for review." "$tel" \
          || fail "$LANE F2b: no Blocked line"
        grep -qF "Building: zz fin fail finished on the background lane." "$tel" \
          && fail "$LANE F2c: a FAILING step was announced as finished"
        ok "$LANE F2: a failing build verdict posts Blocked and never a finished line, and HALTs (rc 3)"
        ;;
      f3)
        run_lane "$LANE" "f3-$tag" "$SCR/q-fin-verify.txt" LANE_TASK_ID=vi-aaaaaaaaaaaa FAIL_BRIEF=zz-fin-verify; rc=$?
        [ "$rc" -eq 3 ] || fail "$LANE F3a: a failing verify did not HALT (rc $rc)"
        grep -qF "Verifying: zz fin verify check finished." "$tel" \
          && fail "$LANE F3b: a FAILING verify was announced as finished"
        ok "$LANE F3: a failing verify verdict never posts its check-finished line"
        ;;
      f4)
        run_lane "$LANE" "f4-$tag" "$SCR/q-fin-esc.txt" LANE_TASK_ID=vi-aaaaaaaaaaaa PATH="$FAKEBIN_STUCK:$PATH"; rc=$?
        [ "$rc" -eq 0 ] || fail "$LANE F4a: an escalated run failed outright (rc $rc)"
        grep -qF "Stuck: zz fin esc could not get free capacity — every free helper is rate-limited or down. Flagged for a different approach." "$tel" \
          || fail "$LANE F4b: no Stuck line"
        grep -qF "All queued background work has finished." "$tel" \
          && fail "$LANE F4c: an ESCALATED run still claimed all work finished"
        ok "$LANE F4: an escalated run posts Stuck and never claims the queue finished"
        ;;
      f5)
        key=$(printf '%s' "$SCR/locked-target.txt" | md5sum | cut -c1-12)
        mkdir -p "$SCR/filelocks/$key"
        echo $$ > "$SCR/filelocks/$key/pid"
        date +%s > "$SCR/filelocks/$key/ts"
        run_lane "$LANE" "f5-$tag" "$SCR/q-fin-skip.txt" LANE_TASK_ID=vi-aaaaaaaaaaaa FILELOCKWAIT=0; rc=$?
        [ "$rc" -eq 0 ] || fail "$LANE F5a: a file-skipped run failed outright (rc $rc)"
        grep -qF "Waiting: zz fin skip needs a file another lane is editing, so this pass skipped it instead of risking overlapping edits. Requeue it later." "$tel" \
          || fail "$LANE F5b: no Waiting (file-skip) line"
        grep -qF "All queued background work has finished." "$tel" \
          && fail "$LANE F5c: a FILE-SKIPPED run still claimed all work finished"
        ok "$LANE F5: a file-locked skip posts Waiting and never claims the queue finished"
        ;;
      *) fail "unknown case $CASE";;
    esac
  done
done

rm -rf "$SCR"
echo "# pass $PASS"
echo "ALL TESTS PASSED"
