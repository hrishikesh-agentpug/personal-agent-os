#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# pa free stack waterfall runner (the lane.sh file name is legacy). Usage:
#   BRIEFS_DIR=<dir with <brief>.md> bash pa/scripts/free-stack/lane.sh <queue-file>   # each queue line is the brief's bare name or its file name (<brief> or <brief>.md)
# Queue file: one brief basename per line (# comments). Builds vs verifies are picked by name
# (*verify*, *-r<N> = verify chain). Chain order: chains.sh (re-read before every brief).
# Launch detached (PowerShell Start-Process -WindowStyle Hidden) so session teardown cannot kill it.
# Portability: the runner calls lane_timeout (timeout → gtimeout → pure-bash fallback) — a native macOS/Linux box may carry neither binary.
# Status: $LANE_LOG_DIR/lane.status (START/END/SKIP/RATELIMIT/INCOMPLETE/EXHAUSTED/QUEUE DONE).
# Lane runner (operator rules 2026-09-29):
#  verify/review briefs (*verify*, *-r<N>): dclaude --swe2 -> opencode space-bunny -> kilo best free coding models
#  build briefs:                            opencode space-bunny -> kilo best free coding models
#  Each candidate is first probed (180 s, must answer PROBE_OK); an unresponsive or rate-limited candidate is skipped.
#  dclaude runs ONE at a time machine-wide (mkdir lock). All candidates down -> one reset-aware decision: wait once if an advertised rate-limit reset is <=300s, else ESCALATE (operator 2026-10-26).
# Usage: lane.sh <queue-file> [wait-for-END-of-brief]
set -u
# WP-F core-mutation guard (2026-11-05): every candidate below is a SANCTIONED
# pa-core executor. Exporting the lane var here (before any candidate loop) is
# the discriminator the PreToolUse hook `core-mutation-guard.py` reads — without
# it a lane shell that also inherited PA_WORKER_RESOURCE would be denied pa-core
# writes/builds. Conversation turn workers carry the worker var WITHOUT this one
# and are denied pa-core edits/builds by the hook.
export PA_FREE_STACK_LANE=1
# Repo root derives from this script's own location (never a hardcoded machine
# path); cygpath keeps the same D:/-form the native children expect.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO_ROOT="$(cygpath -m "$REPO_ROOT" 2>/dev/null || printf '%s' "$REPO_ROOT")"
LOGDIR="${LANE_LOG_DIR:-$REPO_ROOT/scratch/lane-logs}"; mkdir -p "$LOGDIR"; STATUS="$LOGDIR/lane.status"
# Async work registry writer (async-work-visibility SPEC 2026-10-28 §6.1). One append-only
# observation line per STATE TRANSITION (never per candidate): the conversation's background-
# work chip and the escalation router read it via readLiveAsyncWork (pa/src/lib/observations.ts).
# The file name carries the `dispatch-` prefix so the dead-run file is reaped by
# observations-prune for free (§3.3). Placed here, above the STARTUP line, so the `started`
# emit below is not a command-not-found (the spec's "after filelock.sh" anchor is lower
# in this file than STARTUP).
ASYNC_LANE_ID="$(basename "$LOGDIR")"
ASYNC_WRITER="dispatch-lane-$(printf '%s' "$ASYNC_LANE_ID" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9@#+._-' '-')"
ASYNC_OBS_FILE="${PA_HOME:-$HOME/.pa}/observations/${ASYNC_WRITER}.jsonl"
# Liveness pid (§3.2). The reader's isProcessAlive is process.kill(pid,0) — a WINDOWS pid.
# A Git Bash `$$` is an MSYS pid that never resolves there, which would make EVERY row read
# live:false and defeat §3's dead-lane detection entirely; /proc/<msyspid>/winpid is the real
# pid, `$$` is only the fallback if that file is missing.
ASYNC_PID="$(cat "/proc/$$/winpid" 2>/dev/null | tr -d ' \r\n')"; [ -n "$ASYNC_PID" ] || ASYNC_PID="$$"
async_emit() { # $1 = state token, $2 = optional sub-token, $3 = brief, $4 = task id
  local note="$1"
  if [ -n "${2:-}" ]; then note="$1:$2:${4:-}:${3:-}"
  elif [ -n "${3:-}" ]; then note="$1:${4:-}:${3}"
  elif [ -n "${4:-}" ]; then
    # started / done / escalated carry no brief: still stamp the binding (WP-5, 2026-11-08), or the
    # registry reads a bound lane as unbound until its first running line. vi- ids only: the registry's
    # strict grammar reads vi- in this slot, a tt- id would read as a brief name.
    case "${4}" in vi-[0-9a-f]*) note="$1:${4}";; esac
  fi
  local ts; ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  mkdir -p "$(dirname "$ASYNC_OBS_FILE")"
  printf '{"ts":"%s","kind":"observed","source":"window","provider":"lane","session":"lane:%s","repo":"pa-framework","pid":%s,"dispatchId":"lane-%s","note":"%s","paths":["@dispatch:lane-%s"]}\n' \
    "$ts" "$ASYNC_LANE_ID" "$ASYNC_PID" "$ASYNC_LANE_ID" "$note" "$ASYNC_LANE_ID" >> "$ASYNC_OBS_FILE"
}
# Per-queue single-runner lock (WP-5, 2026-11-08: two lane.sh ran the SAME queue 50 s apart). mkdir is
# atomic; the holder pid is an MSYS pid, so liveness is /proc/<pid>. A stale lock (dead holder, or a
# lock with no pid after 1 s) is moved aside and retaken. Exit 4 = a live runner already owns the queue.
QBS='\'; QPATH="${1//"$QBS"/\/}"
case "$QPATH" in /*|[A-Za-z]:*) ;; *) QPATH="$REPO_ROOT/$QPATH";; esac
QKEY="$(printf '%s' "$QPATH" | tr 'A-Z' 'a-z' | cksum | cut -d' ' -f1)"
QLOCK="${LANE_QUEUE_LOCK_DIR:-$REPO_ROOT/scratch}/lane-queue-$QKEY.lock"
mkdir -p "$(dirname "$QLOCK")"
if ! mkdir "$QLOCK" 2>/dev/null; then
  QHOLDER="$(cat "$QLOCK/pid" 2>/dev/null)"
  if [ -z "$QHOLDER" ]; then sleep 1; QHOLDER="$(cat "$QLOCK/pid" 2>/dev/null)"; fi
  if [ -n "$QHOLDER" ] && [ -d "/proc/$QHOLDER" ]; then
    echo "$(date +%H:%M:%S) REFUSED queue=$1 already running (pid $QHOLDER)" >> "$STATUS"
    exit 4
  fi
  mv "$QLOCK" "$QLOCK.stale.$$" 2>/dev/null && rm -rf "$QLOCK.stale.$$"
  mkdir "$QLOCK" 2>/dev/null || { echo "$(date +%H:%M:%S) REFUSED queue=$1 (lock race)" >> "$STATUS"; exit 4; }
fi
echo "$$" > "$QLOCK/pid"
trap '[ "$(cat "$QLOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$QLOCK"' EXIT
. "$REPO_ROOT/pa/scripts/free-stack/lane-register.sh"   # defines lane_post_step (used by emit_step) + lane_register_*
async_emit started "" "" "${LANE_TASK_ID:-}"
# Uniform lane lines (WP-H, 2026-11-05): see lane.sh's block above its emit_step — a lane
# line with NO current candidate carries the LAST candidate that held work, or the compact
# skipped summary when no candidate ever won; no evidence at all stays run-only.
last_work_cli=""; last_work_model=""; skipped_seen=""
record_skip() { # $1 = cli, $2 = model — one candidate that did not hold work; dedup, order kept
  local ent="$1/$2"
  case ",$skipped_seen," in *",$ent,"*) return 0;; esac
  skipped_seen="${skipped_seen:+$skipped_seen,}$ent"; return 0
}
# Uniform lane lines F1 (2026-11-05): see lane.sh's adopted_task_id above its emit_step —
# an UNBOUND run (LANE_TASK_ID unset) that was ADOPTED reports its progress lines into the
# adopted turn (${PA_HOME:-$HOME/.pa}/lane-adoption.jsonl, laneId FIRST key, latest line
# wins, one read per emit). Fail-safe empty on any read error: the line is then dropped
# exactly as before — never a fabricated destination.
adopted_task_id() { # print the adopted turn id for $ASYNC_LANE_ID; '' when none/unreadable
  local f="${PA_HOME:-$HOME/.pa}/lane-adoption.jsonl"
  [ -f "$f" ] || return 0
  grep -F "\"laneId\":\"$ASYNC_LANE_ID\"" "$f" 2>/dev/null | tail -n 1 \
    | sed -n 's/.*"taskId":"\(vi-[0-9a-f]\{12\}\)".*/\1/p'
}
emit_step() { # $1 = full plain-language sentence; $2/$3 = the candidate cli/model it is about (optional)
  local task_id="${LANE_TASK_ID:-}"
  # F1 (2026-11-05): an unbound ADOPTED run reports into its adopted turn (see adopted_task_id)
  [ -n "$task_id" ] || task_id="$(adopted_task_id)"
  [ -n "$task_id" ] || return 0
  # Sub-worker attribution (failover-worker-attribution D13, operator Q6, 2026-10-30): see lane.sh's
  # emit_step. Only opencode/kilo carry the model (invoke() hands them -m; dclaude runs --swe2, no model).
  local sw=("--sub-worker-run=$ASYNC_LANE_ID")
  if [ -n "${2:-}" ]; then
    sw+=("--sub-worker-cli=$2")
    case "$2" in opencode|kilo) [ -n "${3:-}" ] && sw+=("--sub-worker-model=$3");; esac
  elif [ -n "$last_work_cli" ]; then
    # run-level line (WP-H): the last candidate that held work, same rules as a milestone line
    sw+=("--sub-worker-cli=$last_work_cli")
    case "$last_work_cli" in opencode|kilo) [ -n "$last_work_model" ] && sw+=("--sub-worker-model=$last_work_model");; esac
  elif [ -n "$skipped_seen" ]; then
    # nothing ever won (WP-H): the compact skipped summary; the writer caps the payload at the last 3
    sw+=("--sub-worker-skipped=$(printf '%s' "$skipped_seen" | awk -F, '{if (NF>3) printf "%s,%s,%s", $(NF-2), $(NF-1), $NF; else printf "%s", $0}')")
  fi
  lane_post_step "$task_id" "$1" "${sw[@]}"   # a rejected/failed post is logged to lane.status (STEPFAIL), not swallowed
}
BRIEFS="${BRIEFS_DIR:?set BRIEFS_DIR to the folder holding <brief>.md}"
LOCK="$REPO_ROOT/scratch/lane-dclaude.lock"
# Cross-lane source-file lock (2026-10-28 app.js interleaving): briefs declare the files
# they edit with one `FILES: <path>` line each; mechanics live in filelock.sh.
. "$REPO_ROOT/pa/scripts/free-stack/filelock.sh"
# QD1 2026-11-11: shared dead-verdicts — v2 now reads/honors cross-session dead markers (quota 4h, no-output strikes)
. "$REPO_ROOT/pa/scripts/free-stack/model-verdicts.sh"
lane_register_start "$1" || true   # self-register in lane-launches.json (fail-open; see lane-register.sh)
lane_resume_init "$1" || true   # resume list: a LANE_RESUME=1 relaunch skips the briefs the dead run completed
KILO="kilo:kilo/nvidia/nemotron-3-ultra-550b-a55b:free kilo:kilo/stepfun/step-3.7-flash:free kilo:kilo/poolside/laguna-s-2.1:free kilo:kilo/thinkingmachines/inkling-small:free kilo:kilo/dots-studio/dots-3-note-preview:free kilo:kilo/poolside/laguna-xs-2.1:free"  # ranked 2026-09-30: benchmarks + local runs (laguna-s quits early here); qwen3.8 excluded (kilo tool-schema error)
KILOZ="kilo:zai-coding-plan/glm-5.3-flash"
VERIFIERS="${URB_VERIFIERS:-$KILO opencode:opencode/space-bunny-free $KILOZ}"
BUILDERS="${URB_BUILDERS:-opencode:opencode/space-bunny-free $KILO $KILOZ}"
cd "$REPO_ROOT" || exit 2
prompt() { echo "Read $BRIEFS/$1.md and execute it exactly. Report per its FINAL REPORT / FINAL section."; }
declared_report() { # $1 = brief name; prints the brief's declared REPORT path (backticked in the md), '' if none
  local m
  # The path carries spaces ("Personal Assistant"), so only a BACKTICKED token is safe: a
  # space-excluding class would truncate the match mid-path and resolve the wrong file.
  m="$(grep -oE '`[^`]*'"$1"'-REPORT\.md`' "$BRIEFS/$1.md" 2>/dev/null | tr -d '`' | grep '/' | tail -n 1)"
  [ -z "$m" ] && m="$(grep -oE '`[^`]*'"$1"'-REPORT\.md`' "$BRIEFS/$1.md" 2>/dev/null | tr -d '`' | tail -n 1)"
  [ -z "$m" ] && return 0
  case "$m" in /*|[A-Za-z]:*) ;; *) m="$REPO_ROOT/$m";; esac
  printf '%s' "$m"
}
ratelimited() { tail -n 40 "$1" | grep -qE "Rate limit exceeded|rate_limit_error|Too Many Requests|HTTP 429|status(Code)?[:= ]+429|[Qq]uota exceeded|[Ee]xceeded your [Qq]uota|[Qq]uota reached|[Ii]ndividual quota|[Ff]ree usage limit|[Ii]nsufficient (credits|balance)|FreeUsageLimitError|resource_exhausted|[Rr]eached (free )?(model )?rate limit|[Rr]ate[- ]limited|rate limit will reset|limit will reset in"; }
soonest_reset_secs() { # $1 = log file; prints the SOONEST advertised reset in seconds, ONLY if <=300, else nothing
  # Conservative by design (operator 2026-10-26): parsed reset durations can overstate by hours —
  # a timezone-naive parse once reported ~292 minutes for a reset that had already happened (the
  # z.ai/Singapore-time incident class). So only a provably-short reset may be waited on: durations
  # in minutes/hours are normalized to seconds and anything over 300 is treated as "no reliable
  # reset" — the caller escalates instead of guessing.
  [ -f "$1" ] || return 0
  grep -ioE "reset(s| in| after)?[^0-9]{0,25}[0-9]+[ ]*(seconds?|secs?|minutes?|mins?|s|m)\b|retry[ -]?after[^0-9]{0,25}[0-9]+[ ]*(seconds?|secs?|s)?\b" "$1" 2>/dev/null \
    | sed -E 's/.*[^0-9]([0-9]+)[ ]*([A-Za-z]+)?([^0-9A-Za-z]*$|$)/\1 \2/' \
    | awk 'BEGIN{b=""} {n=$1+0; u=tolower($2); if (u=="" || u=="s" || u=="sec" || u=="secs" || u=="second" || u=="seconds") s=n; else s=n*60; if (s<=300 && (b=="" || s<b)) b=s} END{if (b!="") print b}'
}
notereset() { # $1 = a failed attempt's log; fold its soonest short reset into $bestreset (min wins)
  r=$(soonest_reset_secs "$1"); [ -n "$r" ] && { [ -z "$bestreset" ] || [ "$r" -lt "$bestreset" ]; } && bestreset=$r; return 0
}
admit_gate() { # Memory admission is decided ONLY by the global control (pa/src/lib/dynamic-slots.ts via `pa admit`); this lane keeps no gate of its own. Exit 0 = go. Exit 1 = denied: one WAIT line, sleep 60, retry, at most 30 times, then proceed anyway (the control owns policy; the lane never blocks forever). pa admit missing or any exit other than 0/1: proceed (fail open).
  local n=0 out rc
  while :; do
    out=$(pa admit --class background 2>/dev/null); rc=$?
    [ "$rc" = 0 ] && return 0
    [ "$rc" != 1 ] && return 0
    n=$((n + 1))
    [ $n -gt 30 ] && return 0
    if [ "${admitwait_logged:-0}" = 0 ]; then
      echo "$(date +%H:%M:%S) WAIT ${brief:-?} — global memory control denied: $(printf '%s' "$out" | head -n 1)" >> "$STATUS"
      admitwait_logged=1
    fi
    sleep 60
  done
}
npm_cli_path() { # $1 = cli; PATH first, then the npm global prefix (extensionless shim, else .cmd); never a literal drive path
  local p pre; p="$(command -v "$1" 2>/dev/null)"; if [ -n "$p" ]; then printf '%s' "$p"; return 0; fi
  pre="$(npm config get prefix 2>/dev/null)"; if command -v cygpath >/dev/null 2>&1; then pre="$(cygpath -u "$pre" 2>/dev/null || printf '%s' "$pre")"; fi
  if [ -e "$pre/$1" ]; then printf '%s' "$pre/$1"; else printf '%s' "$pre/$1.cmd"; fi
}
lane_timeout() { # $1 = seconds, rest = command; exit 124 on timeout (GNU timeout semantics)
  if command -v timeout >/dev/null 2>&1; then timeout "$@" <&0 & wait $!; return $?; fi
  if command -v gtimeout >/dev/null 2>&1; then gtimeout "$@" <&0 & wait $!; return $?; fi
  local secs="$1"; shift
  "$@" &
  local cpid=$! flag="${TMPDIR:-/tmp}/lane-timeout.$$.$RANDOM" wpid rc
  ( sleep "$secs"; : > "$flag"; kill -TERM "$cpid" 2>/dev/null; sleep 5; kill -KILL "$cpid" 2>/dev/null ) >/dev/null 2>&1 &
  wpid=$!
  wait "$cpid"; rc=$?
  kill "$wpid" 2>/dev/null; wait "$wpid" 2>/dev/null
  if [ -f "$flag" ]; then rm -f "$flag"; return 124; fi
  return $rc
}

invoke() { # cli model msg log timeout
  local oc="" kc=""; case "$1" in opencode) oc="$(npm_cli_path opencode)";; kilo) kc="$(npm_cli_path kilo)";; esac
  # WP-D (cli-fleet): `pa hop` wraps every CLI call (hop ledger row + git-stash shim + dispatch window);
  # argv after `--` is byte-identical to the direct form. `pa` absent => direct invoke, one STATUS note.
  if command -v pa >/dev/null 2>&1; then
    local hopd="lane:$ASYNC_LANE_ID:${brief:-probe}"
    case "$1" in
      # `bash` prefix: the npm-global {opencode,kilo} shims are extensionless sh shims, which pa hop's Node spawn
      # cannot exec directly on Windows (ENOENT, found by test-model-verdicts E2E); argv after the shim is unchanged.
      opencode) lane_timeout "$5" pa hop --from lane --model "$2" --guard git-stash --dispatch "$hopd" --log "$4" -- bash "$oc" run --auto -m "$2" "$3" > "$4" 2>&1;;
      kilo)     lane_timeout "$5" pa hop --from lane --model "$2" --guard git-stash --dispatch "$hopd" --log "$4" -- bash "$kc" run --auto -m "$2" "$3" > "$4" 2>&1;;
      dclaude)  lane_timeout "$5" pa hop --from lane --model "$2" --guard git-stash --dispatch "$hopd" --log "$4" -- cmd //c dclaude --swe2 -p "$3" --dangerously-skip-permissions > "$4" 2>&1;;
      kgzclaude|kgqclaude) lane_timeout "$5" pa hop --from lane --model "$2" --guard git-stash --dispatch "$hopd" --log "$4" -- cmd //c "$1" -p "$3" --dangerously-skip-permissions < /dev/null > "$4" 2>&1;;
    esac
  else
    if [ "${hopnote_logged:-0}" = 0 ]; then echo "$(date +%H:%M:%S) NOTE pa not on PATH — stash guard + dispatch window inactive for this run" >> "$STATUS"; hopnote_logged=1; fi
    case "$1" in
      opencode) lane_timeout "$5" "$oc" run --auto -m "$2" "$3" > "$4" 2>&1;;
      kilo)     lane_timeout "$5" "$kc" run --auto -m "$2" "$3" > "$4" 2>&1;;
      dclaude)  lane_timeout "$5" cmd //c dclaude --swe2 -p "$3" --dangerously-skip-permissions > "$4" 2>&1;;
      kgzclaude|kgqclaude) lane_timeout "$5" cmd //c "$1" -p "$3" --dangerously-skip-permissions < /dev/null > "$4" 2>&1;;
    esac
  fi; }
# WP-D advisory claims (audit defect-1a): one `pa claim` per brief-declared FILES: path, held beside the
# filelock (which stays the lane-vs-lane authority). Fail-open: pa missing / claim refused => ONE STATUS line.
BRIEF_CLAIMS=""
release_brief_claims() { # releases every claim taken by claim_brief_files; never fails
  local id
  while IFS= read -r id; do [ -n "$id" ] || continue
    pa release "$id" --session "lane:$ASYNC_LANE_ID:${claim_brief:-?}" >/dev/null 2>&1 || true
  done < <(printf '%s' "$BRIEF_CLAIMS")
  BRIEF_CLAIMS=""; return 0
}
claim_brief_files() { # $1 = brief (call after acquire_file_locks succeeded)
  local f out id; claim_brief="$1"; release_brief_claims
  while IFS= read -r f; do [ -n "$f" ] || continue
    id=""
    if command -v pa >/dev/null 2>&1; then
      out=$(pa claim "$f" --session "lane:$ASYNC_LANE_ID:$1" --note "free-stack brief $1" 2>/dev/null)
      id=$(printf '%s\n' "$out" | sed -nE 's/^Claimed (r-[0-9a-f]+).*/\1/p' | head -n 1)
    fi
    if [ -n "$id" ]; then BRIEF_CLAIMS="$BRIEF_CLAIMS$id"$'\n'
    else echo "$(date +%H:%M:%S) CLAIM $1 — advisory claim failed on $f; proceeding (filelock still held)" >> "$STATUS"; fi
  done < <(filelock_paths "$1")
  return 0
}
if [ -n "${2:-}" ]; then until grep -q "END   $2 " "$STATUS"; do sleep 30; done; fi
# P2 silent-exit guard (2026-11-12 MV1 incident): the runner once printed QUEUE DONE one second
# after launch and the job sat "still building" for ~7 h — the queue file's last line had NO
# trailing newline, bash `read` drops a final unterminated line, and the loop body never ran.
# Two guards: the loop below reads a FINAL UNTERMINATED line (`|| [ -n "$line" ]`), and a
# missing/empty queue is a loud FATAL exit, never a quiet QUEUE DONE.
if [ ! -f "$1" ]; then
  echo "$(date +%H:%M:%S) FATAL queue file missing: '$1' — nothing executed; orchestrator must re-dispatch (silent-exit guard 2026-11-12)" >> "$STATUS"
  async_emit failed "" "" "${LANE_TASK_ID:-}"
  lane_register_done halted || true
  exit 5
fi
# A queue line may carry the brief's file name (foo.md) as well as its bare name (foo):
# every brief path below is built as $BRIEFS/<name>.md, so a raw foo.md line resolved to
# foo.md.md — every brief ran and every REPORT was written, and the run still ended
# QUEUE FAILED brief-file-missing (found 2026-12-07). Normalise ONCE, here.
queue_brief_name() { # $1 = raw queue line -> the brief name, any trailing .md stripped
  local b
  b=$(printf '%s' "${1##*|}" | tr -d '\r')
  printf '%s' "${b%.md}"
}

QUEUE_BRIEF_COUNT=0
while IFS= read -r line || [ -n "$line" ]; do
  brief=$(queue_brief_name "$line"); [ -z "$brief" ] && continue; case "$line" in \#*) continue;; esac
  QUEUE_BRIEF_COUNT=$((QUEUE_BRIEF_COUNT+1))
done < "$1"
if [ "$QUEUE_BRIEF_COUNT" -eq 0 ]; then
  echo "$(date +%H:%M:%S) FATAL queue holds no brief lines: '$1' — nothing executed; orchestrator must re-dispatch (silent-exit guard 2026-11-12)" >> "$STATUS"
  async_emit failed "" "" "${LANE_TASK_ID:-}"
  lane_register_done halted || true
  exit 5
fi
escalated_any=0   # run-scoped (§6.3): the lane-terminal token is "escalated" when any brief escalated
skipped_any=0     # run-scoped (audit-fix wave AF-13): a brief skipped for a file lock never finished
ACCEPTED_BRIEFS=""   # every brief this run accepted (post resume-skip); feeds the terminal REPORT check
while IFS= read -r line || [ -n "$line" ]; do
  brief=$(queue_brief_name "$line"); [ -z "$brief" ] && continue; case "$line" in \#*) continue;; esac
  if lane_resume_skip "$brief"; then echo "$(date +%H:%M:%S) RESUME-SKIP $brief -- completed before the restart" >> "$STATUS"; continue; fi
  ACCEPTED_BRIEFS="${ACCEPTED_BRIEFS}${brief}"$'\n'
  # Chain generation is primary (no-defaults wave, 2026-10-29): gen-chains.mjs
  # derives VERIFIERS/BUILDERS from the model catalog + operator prefs. An
  # EXPLICIT LANE_CHAINS override wins over generation (the pin escape —
  # test-model-verdicts.sh case 12 pins its E2E chain this way; explicit beats
  # derived, the same precedence the /model session override has in WP1); the
  # frozen chains.sh is the fail-open floor otherwise.
  if [ -n "${LANE_CHAINS:-}" ]; then . "$LANE_CHAINS"
  elif _gen="$(node "$REPO_ROOT/pa/scripts/free-stack/gen-chains.mjs" 2>/dev/null)" && [ -n "$_gen" ]; then eval "$_gen"
  else . "$REPO_ROOT/pa/scripts/free-stack/chains.sh"
  fi
  case "$brief" in *verify*|*-r[0-9]*) chain=$VERIFIERS;; *) chain=$BUILDERS;; esac
  name=$(echo "$brief" | sed -E 's/^[0-9]+[-_]//; s/[-_]/ /g')  # display name for progress events
  ok=0; bestreset=""; fileskip=0; blockedlogged=0; admitwait_logged=0
  # One reset-aware decision per brief (operator 2026-10-26; replaces the 4x900s loop): pass over
  # $chain once. On exhaustion, if a failed attempt's log advertises a rate-limit reset of <=300
  # seconds, wait exactly that long and retry the chain ONCE (second, final pass). Anything else —
  # no advertised reset, or one longer than 300s — escalates immediately to the global waterfall.
  for attempt in 1 2; do
    for c in $chain; do
      cli=${c%%:*}; model=${c#*:}; tag=$(echo "$cli-$model" | tr '/:' '__')
      # z.ai quiet-window guard generalized (no-defaults wave, 2026-10-29): the
      # stable marker is kilo's z.ai provider slug prefix `zai-` (was the exact
      # string zai-coding-plan/glm-5.3-flash). kg CLIs are Kaggle quota — never
      # window-guarded (operator 2026-09-16).
      case "$model" in *zai-*) if [ "$(date +%u)" -le 5 ]; then hm=$(date +%H%M); if [ "$hm" -ge 1130 ] && [ "$hm" -lt 1530 ]; then record_skip "$cli" "$model"; echo "$(date +%H:%M:%S) SKIP $brief (z.ai: weekday quiet window 11:30-15:30)" >> "$STATUS"; continue; fi; fi;; esac
      # QD1 2026-11-11: honor a fresh cross-session dead verdict (quota 4h / no-output strikes)
      if verdict_dead_fresh "$tag" >/dev/null 2>&1; then
        record_skip "$cli" "$model"
        echo "$(date +%H:%M:%S) SKIP $brief ($cli $model) — shared verdict: dead (set by another session)" >> "$STATUS"
        continue
      fi
      # WP-D (cli-fleet): ONE generic per-model concurrency slot (governor `pa model-cap`; flat
      # <tag>.<k> layout = spec S3, cross-language twin of claimModelSlot). Replaces the hardcoded
      # kg 3-slot block + dclaude $LOCK. Tag deviation from spec S1 (seeded operator rows): dclaude
      # is one swe2 group; kgzclaude/kgqclaude share one per-CLI pool regardless of model label.
      MCAPSLOTS="${PA_HOME:-$HOME/.pa}/model-concurrency-slots"; mkdir -p "$MCAPSLOTS" 2>/dev/null
      mtag="$cli-$model"; case "$cli" in dclaude) mtag="dclaude-swe2";; kgzclaude|kgqclaude) mtag="$cli-default";; esac; mtag=$(echo "$mtag" | tr '/:' '__')
      MCAP=$(pa model-cap --cap "$mtag" 2>/dev/null); case "$MCAP" in ''|*[!0-9]*) MCAP="${PA_MODEL_CAP_DEFAULT:-3}";; esac
      MSLOT=""; now=$(date +%s)
      if [ "${PA_MODEL_CONCURRENCY:-}" != 0 ]; then
        for k in $(seq 1 "$MCAP"); do d="$MCAPSLOTS/$mtag.$k"
          if [ -d "$d" ] && [ -f "$d/ts" ]; then ots=$(cat "$d/ts" 2>/dev/null)
            if [ -n "$ots" ] && [ $((ots + ${PA_MODEL_CAP_STALE_SLOT_MS:-600000} / 1000)) -lt "$now" ]; then rm -rf "$d" 2>/dev/null; fi; fi
          mkdir "$d" 2>/dev/null || continue; echo $$ > "$d/pid"; echo "$now" > "$d/ts"; echo "lane:$ASYNC_LANE_ID" > "$d/writer"; MSLOT="$d"; break; done
        if [ -z "$MSLOT" ]; then
          record_skip "$cli" "$model"
          echo "$(date +%H:%M:%S) SKIP $brief ($cli $model) — model cap $MCAP busy ($mtag)" >> "$STATUS"; continue; fi
      fi
      probe="$LOGDIR/probe-$brief-$tag.txt"
      ptime=180; [ "$cli" = opencode ] && ptime=420; [ "$cli" = kilo ] && ptime=300
      invoke "$cli" "$model" "Reply with exactly: PROBE_OK" "$probe" "$ptime"
      if ! grep -aqx PROBE_OK "$probe" || ratelimited "$probe"; then
        # Governor drop on the CLAIMED tag (lane-v2 keeps no verdicts, so the bridge lives here); only real rate-limit evidence sheds capacity.
        ratelimited "$probe" && { pa model-cap --penalize "$mtag" >/dev/null 2>&1; true; }
        notereset "$probe"
        record_skip "$cli" "$model"
        echo "$(date +%H:%M:%S) SKIP $brief ($cli $model) — probe failed/rate-limited" >> "$STATUS"
        [ -n "$MSLOT" ] && rm -rf "$MSLOT" 2>/dev/null; continue
      fi
      admit_gate
      lockwait=$FILELOCKWAIT
      until acquire_file_locks "$brief"; do
        if [ "$lockwait" -le 0 ]; then fileskip=1; record_skip "$cli" "$model"; [ -n "$MSLOT" ] && rm -rf "$MSLOT" 2>/dev/null; break 2; fi
        holder=$(cat "$FILELOCKDIR/$(lockkey "$BLOCKING_FILE")/brief" 2>/dev/null || echo '?')
        echo "$(date +%H:%M:%S) FILELOCK $brief -- $BLOCKING_FILE held by another lane (brief: $holder); waiting, ${lockwait}s left" >> "$STATUS"
        # §1.4: one `blocked` transition per brief, not one per 30 s wait iteration.
        if [ "$blockedlogged" = 0 ]; then async_emit blocked "" "$brief" "${LANE_TASK_ID:-}"; blockedlogged=1; fi
        sleep 30; lockwait=$((lockwait-30))
      done
      claim_brief_files "$brief"
      log="$LOGDIR/run-$brief-$tag.log"
      echo "$(date +%H:%M:%S) START $brief ($cli $model) attempt=$attempt" >> "$STATUS"
      async_emit running "" "$brief" "${LANE_TASK_ID:-}"
      last_work_cli="$cli"; last_work_model="$model"   # the candidate now holds work (WP-H run-level context)
      touch_file_locks
      case "$brief" in *verify*|*-r[0-9]*) emit_step "Verifying: $name check is underway on the background lane." "$cli" "$model";; *) emit_step "Building: $name is underway on the background build lane." "$cli" "$model";; esac
      invoke "$cli" "$model" "$(prompt "$brief")" "$log" 5400; rc=$?
      [ -n "$MSLOT" ] && rm -rf "$MSLOT" 2>/dev/null
      if ratelimited "$log"; then pa model-cap --penalize "$mtag" >/dev/null 2>&1; notereset "$log"; echo "$(date +%H:%M:%S) RATELIMIT $brief ($cli $model) rc=$rc — next candidate" >> "$STATUS"; record_skip "$cli" "$model"; continue; fi
      if ! tail -n 150 "$log" | grep -qE "^(\*\*)?(VERDICT|Verdict)[:*]|^## VERDICT|^## FINAL|BUILD DONE|BUILD BLOCKED|READY TO BUILD|NOT READY|VERDICT: (PASS|FAIL)"; then echo "$(date +%H:%M:%S) INCOMPLETE $brief ($cli $model) rc=$rc — no final verdict in log; next candidate" >> "$STATUS"; record_skip "$cli" "$model"; if nooutput_strike "$tag" "$log"; then echo "$(date +%H:%M:%S) DEMOTE $brief ($cli $model) — 3 consecutive runs with no final verdict; dead 4h" >> "$STATUS"; fi; continue; fi
      pa model-cap --success "$mtag" >/dev/null 2>&1; true
      nooutput_clear "$tag"
      echo "$(date +%H:%M:%S) END   $brief ($cli $model) rc=$rc" >> "$STATUS"; ok=1
      async_emit done "" "$brief" "${LANE_TASK_ID:-}"
      # Audit-fix wave AF-13: the failing-verdict check runs BEFORE the "finished" line, so a failed step never reads "finished".
      if tail -n 150 "$log" | grep -qE "^\*{0,2}(VERDICT: FAIL|BUILD BLOCKED|NOT READY TO BUILD|NOT SAFE)"; then brief_failing=1; else brief_failing=0; fi
      if [ "$brief_failing" = 0 ]; then case "$brief" in *verify*|*-r[0-9]*) emit_step "Verifying: $name check finished." "$cli" "$model";; *) emit_step "Building: $name finished on the background lane." "$cli" "$model";; esac; fi
      if [ "$brief_failing" = 1 ]; then emit_step "Blocked: $name came back with a failing verdict — the background queue stopped for review." "$cli" "$model"; fi
      if [ "$brief_failing" = 1 ]; then echo "$(date +%H:%M:%S) HALT $brief — a FAIL/BLOCKED verdict; the queue stops here for the orchestrator" >> "$STATUS"; async_emit failed halt "$brief" "${LANE_TASK_ID:-}"; release_brief_claims; release_file_locks; lane_register_done halted || true; exit 3; fi
      lane_resume_mark "$brief"   # ENDed without a FAIL verdict: a LANE_RESUME=1 relaunch skips it
      break
    done
    [ $ok = 1 ] && break
    if [ -n "$bestreset" ] && [ "$attempt" = 1 ]; then
      emit_step "Waiting: $name has a rate-limit reset in ${bestreset}s — holding once, then one last try."
      echo "$(date +%H:%M:%S) EXHAUSTED $brief — every candidate down or rate-limited; advertised reset ${bestreset}s <= 300, waiting once" >> "$STATUS"
      async_emit blocked "" "$brief" "${LANE_TASK_ID:-}"
      sleep "$bestreset"
    else
      break
    fi
  done
  release_brief_claims
  release_file_locks
  if [ "$fileskip" = 1 ]; then
    skipped_any=1
    echo "$(date +%H:%M:%S) SKIP $brief (source file locked by another lane >${FILELOCKWAIT}s; requeue when free)" >> "$STATUS"
    emit_step "Waiting: $name needs a file another lane is editing, so this pass skipped it instead of risking overlapping edits. Requeue it later."
    sleep 30
    continue
  fi
  [ $ok = 1 ] || echo "$(date +%H:%M:%S) ESCALATE $brief — free stack exhausted (all candidates rate-limited/down; no reset <= 300s advertised); orchestrator: fall back to the global waterfall" >> "$STATUS"
  [ $ok = 1 ] || { async_emit failed escalate "$brief" "${LANE_TASK_ID:-}"; escalated_any=1; }
  [ $ok = 1 ] || emit_step "Stuck: $name could not get free capacity — every free helper is rate-limited or down. Flagged for a different approach."
  sleep 30
done < "$1"
# P2 silent-exit contract (2026-11-12 MV1 incident): the runner may print QUEUE DONE only when
# EVERY brief it accepted produced its declared REPORT file (a brief declares one backticked
# `<brief>-REPORT.md` path). A missing report is a LOUD failure — QUEUE FAILED line, non-zero
# exit, registry halted (resume list kept: a LANE_RESUME=1 rerun retries exactly the unfinished
# briefs) — never a silent success the orchestrator reads as "still building" for hours.
missing_reports=""
while IFS= read -r b; do
  [ -z "$b" ] && continue
  if [ ! -f "$BRIEFS/$b.md" ]; then missing_reports="$missing_reports $b(brief-file-missing)"; continue; fi
  rpt="$(declared_report "$b")"
  [ -z "$rpt" ] && continue   # brief declares no REPORT path: nothing to check (legacy briefs)
  [ -f "$rpt" ] || missing_reports="$missing_reports $b(no-REPORT:$rpt)"
done <<< "$ACCEPTED_BRIEFS"
if [ -n "$missing_reports" ]; then
  echo "$(date +%H:%M:%S) QUEUE FAILED $1 — accepted brief(s) ended with no REPORT file:$missing_reports — NOT a success; orchestrator: re-dispatch or inspect (silent-exit guard 2026-11-12)" >> "$STATUS"
  emit_step "Stuck: the background queue stopped with briefs that produced no report. Flagged for the orchestrator to re-dispatch."
  if [ "${escalated_any:-0}" = 1 ]; then async_emit escalated "" "" "${LANE_TASK_ID:-}"; else async_emit failed "" "" "${LANE_TASK_ID:-}"; fi
  lane_register_done halted || true
  exit 6
fi
echo "$(date +%H:%M:%S) QUEUE DONE $1" >> "$STATUS"
lane_register_done || true   # terminal: the lane-silence-watchdog must never relaunch a finished run
if [ "${escalated_any:-0}" = 1 ]; then async_emit escalated "" "" "${LANE_TASK_ID:-}"; else async_emit done "" "" "${LANE_TASK_ID:-}"; fi
# Audit-fix wave AF-13: "finished" only when it is true — no brief escalated (free stack exhausted) and none was skipped for a file lock. A halt exits 3 above and never reaches here.
if [ "${escalated_any:-0}" = 0 ] && [ "${skipped_any:-0}" = 0 ]; then emit_step "All queued background work has finished."; fi
