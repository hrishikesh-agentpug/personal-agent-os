#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# Lane self-registration harness (2026-11-09): a DIRECT `BRIEFS_DIR=<dir> bash lane.sh <queue>` run (no
# launch-lane.ps1) must write its own record into <PA_HOME>/lane-launches.json so the lane-silence-watchdog
# can relaunch it after a reboot. Covers BOTH lane.sh and lane-v2.sh: record while running, terminal at
# QUEUE DONE, upsert-not-duplicate (relaunchCount + laneTaskId survive), LANE_LABEL pass-through from the
# launcher, other labels never clobbered, corrupt registry never overwritten. Scratch PA_HOME / lock dirs only.
# Usage (repo root): bash pa/scripts/free-stack/test-lane-self-register.sh   Prints `# pass N`; non-zero on failure.
_REPO_DERIVED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="${REPO:-$(cygpath -m "$_REPO_DERIVED" 2>/dev/null || printf '%s' "$_REPO_DERIVED")}"
SCR="$REPO/scratch/lanereg-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/briefs" "$SCR/qlocks"
export PA_HOME="$SCR/home"
export PA_MODEL_VERDICT_DIR="$SCR/verdicts"; mkdir -p "$PA_MODEL_VERDICT_DIR"
export LANE_QUEUE_LOCK_DIR="$SCR/qlocks"
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH LANE_LABEL LANE_TASK_ID LANE_REGISTER
REG="$PA_HOME/lane-launches.json"
PASS=0
fail() { echo "FAIL: $1"; echo "(scratch left at $SCR)"; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }
# jq-free JSON probes: field <label> <dotted.path> prints the value ('' when absent); keys lists the labels
field() { node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=r[process.argv[2]];for(const k of process.argv[3].split("."))v=v==null?v:v[k];process.stdout.write(v==null?"":String(v))' "$REG" "$1" "$2" 2>/dev/null; }
keys() { node -e 'process.stdout.write(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))).sort().join(","))' "$REG" 2>/dev/null; }

cat > "$SCR/fakebin/kgzclaude.cmd" <<'EOT'
@echo off
echo PROBE_OK
ping -n 7 127.0.0.1 >nul
echo VERDICT: PASS
EOT
cp "$SCR/fakebin/kgzclaude.cmd" "$SCR/fakebin/kgqclaude.cmd"
printf 'noop brief\n' > "$SCR/briefs/zz-reg-noop.md"
printf 'BUILDERS="kgzclaude:x kgqclaude:x"\nVERIFIERS="kgzclaude:x kgqclaude:x"\n' > "$SCR/chains.sh"
printf 'zz-reg-noop\n' > "$SCR/queue-slow.txt"   # one ~7 s brief: the run is observable MID-flight
: > "$SCR/queue-empty.txt"                         # no briefs: QUEUE DONE immediately
FAKEBIN=$(cd "$SCR/fakebin" && pwd)

# run_lane <script> <logs-dir-name> <queue-file> [KEY=VALUE env...]   (foreground, returns the lane rc)
run_lane() {
  local s="$1" logs="$2" q="$3"; shift 3
  ( export PATH="$FAKEBIN:$PATH"; for kv in "$@"; do export "$kv"; done
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/$logs" LANE_CHAINS="$SCR/chains.sh" \
      LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/$s" "$q" >"$SCR/$logs.out" 2>&1 )
}

for LANE in lane.sh lane-v2.sh; do
  tag="${LANE%.sh}"; rm -f "$REG"
  Q="$SCR/queue-slow.txt"; LABEL="briefs-queue-slow"

  # --- 1: a direct launch registers itself while running ------------------------------------------
  run_lane "$LANE" "A-$tag" "$Q" LANE_TASK_ID=vi-0123456789ab & APID=$!
  for i in $(seq 1 60); do [ -f "$REG" ] && break; sleep 0.5; done
  [ -f "$REG" ] || { kill $APID 2>/dev/null; fail "$LANE 1a: no lane-launches.json while the direct run is up"; }
  [ "$(keys)" = "$LABEL" ] || fail "$LANE 1b: derived label wrong (keys=$(keys), want $LABEL)"
  [ "$(field "$LABEL" state)" = healthy ] || fail "$LANE 1c: state while running is '$(field "$LABEL" state)' (want healthy)"
  [ "$(field "$LABEL" laneTaskId)" = vi-0123456789ab ] || fail "$LANE 1d: LANE_TASK_ID not recorded"
  [ "$(field "$LABEL" queue)" = "$Q" ] || fail "$LANE 1e: queue recorded as '$(field "$LABEL" queue)'"
  [ "$(field "$LABEL" briefs)" = "$SCR/briefs" ] || fail "$LANE 1f: briefs recorded as '$(field "$LABEL" briefs)'"
  [ "$(field "$LABEL" statusFile)" = "$SCR/A-$tag/lane.status" ] || fail "$LANE 1g: statusFile is '$(field "$LABEL" statusFile)' (want the run's own LANE_LOG_DIR/lane.status)"
  case "$(field "$LABEL" pid)" in ''|0|*[!0-9]*) fail "$LANE 1h: pid not a positive integer ('$(field "$LABEL" pid)')";; esac
  [ "$(field "$LABEL" relaunchCount)" = 0 ] || fail "$LANE 1i: relaunchCount not 0"
  wait $APID || fail "$LANE 1j: the direct run failed"
  ok "$LANE: a direct run writes its own record (label derived, task id, queue, briefs, its own status file, winpid)"

  # --- 2: QUEUE DONE marks the record terminal -----------------------------------------------------
  [ "$(field "$LABEL" state)" = done ] || fail "$LANE 2a: state after QUEUE DONE is '$(field "$LABEL" state)' (want done)"
  [ -n "$(field "$LABEL" finishedAt)" ] || fail "$LANE 2b: no finishedAt on the terminal record"
  ok "$LANE: QUEUE DONE marks the record terminal (state done)"

  # --- 3: a second launch of the same label UPSERTS (no duplicate), keeping relaunchCount + id ----
  node -e 'const fs=require("fs");const f=process.argv[1],l=process.argv[2];const r=JSON.parse(fs.readFileSync(f,"utf8"));r[l].relaunchCount=2;r[l].laneTaskId="vi-aaaaaaaaaaaa";r[l].state="pending";r.other={label:"other",state:"pending",pid:1};fs.writeFileSync(f,JSON.stringify(r))' "$REG" "$LABEL"
  run_lane "$LANE" "B-$tag" "$SCR/queue-slow.txt" & BPID=$!   # no LANE_TASK_ID: the recorded one must survive
  for i in $(seq 1 60); do [ "$(field "$LABEL" state)" = healthy ] && break; sleep 0.5; done
  [ "$(keys)" = "$LABEL,other" ] || { kill $BPID 2>/dev/null; fail "$LANE 3a: keys after the second launch = $(keys) (want $LABEL,other: upsert, no duplicate)"; }
  [ "$(field "$LABEL" relaunchCount)" = 2 ] || fail "$LANE 3b: relaunchCount reset to '$(field "$LABEL" relaunchCount)' (want 2 kept)"
  [ "$(field "$LABEL" laneTaskId)" = vi-aaaaaaaaaaaa ] || fail "$LANE 3c: recorded laneTaskId lost on upsert"
  [ "$(field other state)" = pending ] || fail "$LANE 3d: another label's record was clobbered"
  wait $BPID
  ok "$LANE: a second launch upserts the same key (relaunchCount + laneTaskId kept, other labels untouched)"

  # --- 4: LANE_LABEL (the launcher's pass-through) names the key --------------------------------
  rm -f "$REG"
  run_lane "$LANE" "C-$tag" "$SCR/queue-empty.txt" LANE_LABEL=My_Launcher.Label || fail "$LANE 4a: run failed"
  [ "$(keys)" = "My_Launcher.Label" ] || fail "$LANE 4b: LANE_LABEL not used as the key (keys=$(keys))"
  [ "$(field My_Launcher.Label state)" = done ] || fail "$LANE 4c: empty queue did not end terminal"
  ok "$LANE: LANE_LABEL names the record (launch-lane.ps1 passes its -Label so there is no duplicate)"

  # --- 5: a corrupt registry is NEVER overwritten; the run still completes -----------------------
  printf '{"half": {not json' > "$REG"; BEFORE="$(cat "$REG")"
  run_lane "$LANE" "D-$tag" "$SCR/queue-empty.txt"; rc=$?
  [ $rc -eq 0 ] || fail "$LANE 5a: a corrupt registry stopped the run (rc $rc)"
  [ "$(cat "$REG")" = "$BEFORE" ] || fail "$LANE 5b: the corrupt registry was overwritten"
  grep -qa "QUEUE DONE" "$SCR/D-$tag/lane.status" || fail "$LANE 5c: the run did not finish"
  grep -qa "corrupt" "$SCR/D-$tag.out" || fail "$LANE 5d: the skip was not logged"
  ok "$LANE: a corrupt registry is left byte-identical, the skip is logged, the run completes"

  # --- 6: LANE_REGISTER=0 opts out ------------------------------------------------------------
  rm -f "$REG"; run_lane "$LANE" "E-$tag" "$SCR/queue-empty.txt" LANE_REGISTER=0 || fail "$LANE 6a: run failed"
  [ ! -f "$REG" ] || fail "$LANE 6b: LANE_REGISTER=0 still wrote the registry"
  ok "$LANE: LANE_REGISTER=0 opts out"
done

rm -rf "$SCR"
echo "# pass $PASS"
