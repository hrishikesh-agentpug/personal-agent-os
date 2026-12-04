#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# Lane progress-post harness (2026-11-09). Incident: two lanes relaunched through launch-lane.ps1 posted ZERO
# task.progress lines for hours -- the ledger refused them (the bound task was already `done`) and emit_step
# discarded the refusal (>/dev/null 2>&1 || true). Covers lane.sh AND lane-v2.sh:
#   1. a launch-lane.ps1-style launch (LANE_TASK_ID + LANE_LABEL + LANE_LOG_DIR in the env) POSTS its progress
#      lines to the telemetry writer, bound to that task id (the writer is replaced via LANE_TELEMETRY_SCRIPT);
#   2. a writer that REFUSES the post (ok:false, exit 0) leaves a STEPFAIL line in lane.status, once per
#      distinct message, and never fails the run;
#   3. launch-lane.ps1 builds its command with LANE_TASK_ID and LANE_LABEL exported.
# Scratch PA_HOME / lock dirs only. Usage (repo root): bash pa/scripts/free-stack/test-lane-progress-post.sh
_REPO_DERIVED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="${REPO:-$(cygpath -m "$_REPO_DERIVED" 2>/dev/null || printf '%s' "$_REPO_DERIVED")}"
SCR="$REPO/scratch/lanepost-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/briefs" "$SCR/qlocks"
export PA_HOME="$SCR/home"
export PA_MODEL_VERDICT_DIR="$SCR/verdicts"; mkdir -p "$PA_MODEL_VERDICT_DIR"
export LANE_QUEUE_LOCK_DIR="$SCR/qlocks"
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH LANE_LABEL LANE_TASK_ID LANE_REGISTER FAKE_TEL_FAIL
PASS=0
fail() { echo "FAIL: $1"; echo "(scratch left at $SCR)"; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }

cat > "$SCR/fake_telemetry.py" <<'EOT'
import json, os, sys
with open(os.environ["FAKE_TEL_LOG"], "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\n")
if os.environ.get("FAKE_TEL_FAIL"):
    print(json.dumps({"ok": False, "error": "task vi-x is done; a background run's progress is accepted only while the task is running"}))
else:
    print(json.dumps({"ok": True}))
EOT
cat > "$SCR/fakebin/kgzclaude.cmd" <<'EOT'
@echo off
echo PROBE_OK
ping -n 4 127.0.0.1 >nul
echo VERDICT: PASS
EOT
cp "$SCR/fakebin/kgzclaude.cmd" "$SCR/fakebin/kgqclaude.cmd"
printf 'noop brief\n' > "$SCR/briefs/zz-post-noop.md"
printf 'BUILDERS="kgzclaude:x kgqclaude:x"\nVERIFIERS="kgzclaude:x kgqclaude:x"\n' > "$SCR/chains.sh"
printf 'zz-post-noop\n' > "$SCR/queue.txt"
FAKEBIN=$(cd "$SCR/fakebin" && pwd)

# run_lane <script> <logs-dir-name> [KEY=VALUE env...]  -- the env a launch-lane.ps1 start provides
run_lane() {
  local s="$1" logs="$2"; shift 2
  ( export PATH="$FAKEBIN:$PATH" LANE_TELEMETRY_SCRIPT="$SCR/fake_telemetry.py" FAKE_TEL_LOG="$SCR/$logs.tel"
    for kv in "$@"; do export "$kv"; done
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/$logs" LANE_CHAINS="$SCR/chains.sh" \
      LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/$s" "$SCR/queue.txt" >"$SCR/$logs.out" 2>&1 )
}

for LANE in lane.sh lane-v2.sh; do
  tag="${LANE%.sh}"; TID="vi-0123456789ab"

  run_lane "$LANE" "A-$tag" LANE_TASK_ID=$TID LANE_LABEL=launcher-label-$tag || fail "$LANE 1a: run failed"
  [ -s "$SCR/A-$tag.tel" ] || fail "$LANE 1b: a launcher-style launch posted NO progress line to the telemetry writer"
  grep -q "\"--task\", \"$TID\"" "$SCR/A-$tag.tel" || fail "$LANE 1c: the post is not bound to the launch's task id ($(head -1 "$SCR/A-$tag.tel"))"
  grep -q '"--event", "task.progress"' "$SCR/A-$tag.tel" || fail "$LANE 1d: not a task.progress event"
  grep -qa STEPFAIL "$SCR/A-$tag/lane.status" && fail "$LANE 1e: STEPFAIL logged although every post was accepted"
  ok "$LANE: a launch-lane.ps1-style launch posts its progress lines bound to LANE_TASK_ID ($(wc -l < "$SCR/A-$tag.tel") posts)"

  run_lane "$LANE" "B-$tag" LANE_TASK_ID=$TID FAKE_TEL_FAIL=1; rc=$?
  [ $rc -eq 0 ] || fail "$LANE 2a: a refused post failed the run (rc $rc)"
  n=$(grep -ac "STEPFAIL task=$TID" "$SCR/B-$tag/lane.status")
  [ "$n" -eq 1 ] || fail "$LANE 2b: want exactly 1 STEPFAIL line for a repeated identical refusal, got $n"
  grep -a "STEPFAIL" "$SCR/B-$tag/lane.status" | grep -q "is done" || fail "$LANE 2c: STEPFAIL does not carry the writer's reason"
  grep -qa "QUEUE DONE" "$SCR/B-$tag/lane.status" || fail "$LANE 2d: the run did not finish"
  ok "$LANE: a refused progress post is logged once to lane.status (STEPFAIL + reason) and never fails the run"
done

# --- 3: launch-lane.ps1 builds the command the lane needs (task id + label exported) ---------------
PS="$(command -v powershell.exe || true)"
if [ -n "$PS" ]; then
  CMDLINE="$("$PS" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -w "$REPO/pa/scripts/free-stack/launch-lane.ps1")" \
    -Briefs "D:/x/briefs" -Queue "D:/x/queue.txt" -Label wp-test -LaneTaskId vi-0123456789ab -PrintCmdOnly 2>&1 | tr -d '\r')"
  case "$CMDLINE" in *"export LANE_TASK_ID='vi-0123456789ab'"*) ;; *) fail "3a: launch-lane.ps1 does not export LANE_TASK_ID ($CMDLINE)";; esac
  case "$CMDLINE" in *"LANE_LABEL='wp-test'"*) ;; *) fail "3b: launch-lane.ps1 does not export LANE_LABEL ($CMDLINE)";; esac
  ok "launch-lane.ps1 exports LANE_TASK_ID and LANE_LABEL into the lane's environment"
else
  echo "skip - powershell.exe not found (launch-lane.ps1 command-build check)"
fi

rm -rf "$SCR"
echo "# pass $PASS"
