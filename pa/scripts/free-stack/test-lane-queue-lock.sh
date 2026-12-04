#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# WP-5 (adoption race, 2026-11-08) lane harness: the binding stamp on id-less tokens + the per-queue
# single-runner lock, for BOTH lane.sh and lane-v2.sh. Runs under a SCRATCH PA_HOME and a scratch lock
# dir (LANE_QUEUE_LOCK_DIR) — never the real ~/.pa or the real lane locks. Prints `# pass N`; exit non-zero on failure.
# Usage (repo root): bash pa/scripts/free-stack/test-lane-queue-lock.sh
_REPO_DERIVED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="${REPO:-$(cygpath -m "$_REPO_DERIVED" 2>/dev/null || printf '%s' "$_REPO_DERIVED")}"
SCR="$REPO/scratch/lqlock-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/briefs" "$SCR/qlocks"
export PA_HOME="$SCR/home"
export PA_MODEL_VERDICT_DIR="$SCR/verdicts"; mkdir -p "$PA_MODEL_VERDICT_DIR"
export LANE_QUEUE_LOCK_DIR="$SCR/qlocks"
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH
PASS=0
fail() { echo "FAIL: $1"; echo "(scratch left at $SCR)"; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }

# fake candidate: answers the probe, works ~7 s (so a second runner can collide), then passes
cat > "$SCR/fakebin/kgzclaude.cmd" <<'EOF'
@echo off
echo PROBE_OK
ping -n 7 127.0.0.1 >nul
echo VERDICT: PASS
EOF
cp "$SCR/fakebin/kgzclaude.cmd" "$SCR/fakebin/kgqclaude.cmd"
printf 'noop lock brief\n' > "$SCR/briefs/zz-lock-noop.md"
printf 'BUILDERS="kgzclaude:x kgqclaude:x"\nVERIFIERS="kgzclaude:x kgqclaude:x"\n' > "$SCR/chains.sh"
printf 'zz-lock-noop\n' > "$SCR/queue.txt"
FAKEBIN=$(cd "$SCR/fakebin" && pwd)
TID="vi-0123456789ab"

# usage: run_lane <lane-script> <logs-dir-name> [task-id]  -> runs in the foreground, returns lane rc
run_lane() {
  ( export PATH="$FAKEBIN:$PATH"; [ -n "${3:-}" ] && export LANE_TASK_ID="$3"
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/$2" LANE_CHAINS="$SCR/chains.sh" \
      LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/$1" "$SCR/queue.txt" >/dev/null 2>&1 )
}
obs_of() { printf '%s/observations/dispatch-lane-%s.jsonl' "$PA_HOME" "$1"; }

for LANE in lane.sh lane-v2.sh; do
  tag="${LANE%.sh}"
  # --- A: a runner holds the queue; a second runner of the SAME queue exits 4 ---------------------
  run_lane "$LANE" "A-$tag" "$TID" &
  APID=$!
  for i in $(seq 1 40); do ls "$LANE_QUEUE_LOCK_DIR"/lane-queue-*.lock/pid >/dev/null 2>&1 && break; sleep 0.5; done
  ls "$LANE_QUEUE_LOCK_DIR"/lane-queue-*.lock/pid >/dev/null 2>&1 || { kill $APID 2>/dev/null; fail "$LANE 1a: no lock dir while the first runner is up"; }
  run_lane "$LANE" "B-$tag" "$TID"; rc=$?
  [ $rc -eq 4 ] || fail "$LANE 1b: second runner of the same queue exited $rc (want 4)"
  grep -qa "REFUSED queue=" "$SCR/B-$tag/lane.status" || fail "$LANE 1c: no REFUSED line in the refused runner's lane.status"
  [ ! -f "$(obs_of "B-$tag")" ] || fail "$LANE 1d: the refused runner still wrote an async observation (started token)"
  wait $APID; arc=$?
  [ $arc -eq 0 ] || fail "$LANE 1e: the first runner exited $arc (want 0)"
  ls "$LANE_QUEUE_LOCK_DIR"/lane-queue-*.lock >/dev/null 2>&1 && fail "$LANE 1f: the lock survived the first runner's exit"
  ok "$LANE: a second runner of the same queue exits 4 (REFUSED, no observation), the lock releases at exit"

  # --- B: the started / terminal tokens carry the binding ----------------------------------------
  OBS="$(obs_of "A-$tag")"
  grep -qa "\"note\":\"started:$TID\"" "$OBS" || fail "$LANE 2a: started token lacks the bound id ($(grep -a '"note":"started' "$OBS" | head -1))"
  grep -qa "\"note\":\"done:$TID\"" "$OBS" || fail "$LANE 2b: terminal done token lacks the bound id"
  grep -qa "\"note\":\"running:$TID:zz-lock-noop\"" "$OBS" || fail "$LANE 2c: the running token regressed"
  ok "$LANE: started and terminal tokens carry the bound vi- id (running token unchanged)"

  # --- C: a lane with NO task id stays bare (the registry must still see it as unbound) -----------
  run_lane "$LANE" "C-$tag" || fail "$LANE 3a: bare run failed"
  grep -qa '"note":"started"' "$(obs_of "C-$tag")" || fail "$LANE 3b: a bare lane's started token is no longer bare"
  ok "$LANE: an id-less lane still writes bare started (truly unbound stays unbound)"

  # --- D: a stale lock (dead holder pid) is cleared and the run proceeds -------------------------
  ( sleep 0 ) & DEAD=$!; wait $DEAD
  QPATH="$SCR/queue.txt"
  KEY="$(printf '%s' "$QPATH" | tr 'A-Z' 'a-z' | cksum | cut -d' ' -f1)"
  mkdir -p "$LANE_QUEUE_LOCK_DIR/lane-queue-$KEY.lock"; echo 9999999 > "$LANE_QUEUE_LOCK_DIR/lane-queue-$KEY.lock/pid"
  run_lane "$LANE" "D-$tag"; rc=$?
  [ $rc -eq 0 ] || fail "$LANE 4a: a stale lock was not cleared (rc $rc; $(tail -2 "$SCR/D-$tag/lane.status" 2>/dev/null))"
  ls "$LANE_QUEUE_LOCK_DIR"/lane-queue-*.lock* >/dev/null 2>&1 && fail "$LANE 4b: leftover lock or .stale dir after a stale takeover"
  ok "$LANE: a stale lock (dead pid) is cleared and the run proceeds"
done

rm -rf "$SCR"
echo "# pass $PASS"
