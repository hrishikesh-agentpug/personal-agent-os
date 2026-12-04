# Runner self-registration (2026-11-09), sourced by lane.sh and lane-v2.sh.
# Incident: runs started the documented way (`BRIEFS_DIR=<dir> bash pa/scripts/free-stack/lane.sh <queue>`)
# never got a record in <PA_HOME>/lane-launches.json (only launch-lane.ps1 wrote one), so the
# lane-silence-watchdog could not relaunch them after a reboot. Now the RUNNER registers itself:
#   lane_register_start <queue-arg>   at start (after the per-queue lock, so a REFUSED run never registers)
#   lane_register_done                after QUEUE DONE -> record state 'done' (terminal, never relaunched)
#   lane_register_done cancelled      from the TERM/INT/HUP trap -> state 'cancelled' (terminal too)
# Record key = label: $LANE_LABEL, else derived from the briefs dir + queue basename. launch-lane.ps1
# exports its -Label as LANE_LABEL, so a launcher start and the runner upsert the SAME key (no duplicate;
# relaunchCount / laneTaskId survive). The read-modify-write runs under the filelock.sh named lock and
# is FAIL-OPEN: a corrupt/unreadable registry is left untouched, a lock timeout skips, and no failure
# here ever stops the run. LANE_REGISTER=0 disables. Writer: lane-registry.mjs (same dir).
LANE_REG_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
type named_lock_acquire >/dev/null 2>&1 || . "$LANE_REG_HERE/filelock.sh"
LANE_REG_LABEL_VAL=""

_lane_reg_win() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; } # node on Windows does not read /c/... paths

_lane_reg_label() { # $1 = absolute queue path, $2 = briefs dir
  # An explicit LANE_LABEL (launch-lane.ps1's -Label) is used VERBATIM: the launcher keys its own record
  # by the raw label, so any normalising here would split one run into two records.
  [ -n "${LANE_LABEL:-}" ] && { printf '%s' "$LANE_LABEL"; return 0; }
  printf '%s' "$(basename "${2%/}")-$(basename "${1%.*}")" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9._-' '-'
}

_lane_reg_run() { # $1 = register|finish ; env LANE_REG_* already exported by the caller
  local rc=0
  if ! named_lock_acquire "lane-launches" 10; then
    echo "lane-register: registry lock busy >10s; skipped ($1)" >&2; return 0
  fi
  node "$(_lane_reg_win "$LANE_REG_HERE")/lane-registry.mjs" "$1" || rc=$?
  named_lock_release
  [ "$rc" -eq 0 ] || echo "lane-register: $1 did not complete (rc=$rc); registry left as is, run continues" >&2
  return 0
}

lane_register_start() { # $1 = the queue argument as given to the runner
  [ "${LANE_REGISTER:-1}" = 0 ] && return 0
  command -v node >/dev/null 2>&1 || { echo "lane-register: node not on PATH; skipped" >&2; return 0; }
  local home="${PA_HOME:-$HOME/.pa}" q="${QPATH:-$1}" b="$BRIEFS"
  case "$b" in /*|[A-Za-z]:*) ;; *) b="${PA_REPO_ROOT:-$(cd "$LANE_REG_HERE/../../.." && pwd)}/$b";; esac
  LANE_REG_LABEL_VAL="$(_lane_reg_label "$q" "$b")"
  LANE_REG_FILE="$(_lane_reg_win "$home")/lane-launches.json" \
  LANE_REG_LABEL="$LANE_REG_LABEL_VAL" LANE_REG_BRIEFS="$b" LANE_REG_QUEUE="$q" \
  LANE_REG_PID="${ASYNC_PID:-$$}" LANE_REG_STATUS="$(_lane_reg_win "$STATUS")" \
  LANE_REG_TASK_ID="${LANE_TASK_ID:-}" LANE_REG_CONV="${LANE_CONVERSATION_ID:-}" \
    _lane_reg_run register
}

lane_register_done() { # [$1 = outcome, e.g. halted] -> terminal record; a plain finish also drops the resume list
  [ -z "${1:-}" ] && [ -n "$LANE_RESUME_FILE" ] && rm -f "$LANE_RESUME_FILE" 2>/dev/null
  [ "${LANE_REGISTER:-1}" = 0 ] && return 0
  [ -n "$LANE_REG_LABEL_VAL" ] || return 0
  command -v node >/dev/null 2>&1 || return 0
  local state=done; [ "${1:-}" = cancelled ] && state=cancelled
  LANE_REG_STATE="$state" \
  LANE_REG_FILE="$(_lane_reg_win "${PA_HOME:-$HOME/.pa}")/lane-launches.json" \
  LANE_REG_LABEL="$LANE_REG_LABEL_VAL" LANE_REG_OUTCOME="${1:-}" _lane_reg_run finish
}

# Resume list (2026-11-09 verifier): a relaunch after a reboot/crash used to re-run the WHOLE queue from brief 1,
# re-editing landed code and overwriting PASSed REPORT files. Each brief that ENDed without a FAIL verdict is
# appended to <PA_HOME>/lane-resume/<label>.txt (line 1 = `queue=<path>`); a run started with LANE_RESUME=1 (the
# watchdog's relaunch, launch-lane.ps1 -Resume) skips those briefs. A start WITHOUT LANE_RESUME=1 begins a fresh
# list; QUEUE DONE removes it (a HALT keeps it, so a manual `LANE_RESUME=1` rerun can continue after the fix).
#   lane_resume_init <queue-arg>   once, after the queue lock     lane_resume_skip <brief>   0 = skip it
#   lane_resume_mark <brief>       after a brief ENDed without a FAIL verdict
LANE_RESUME_FILE=""; LANE_RESUME_DONE=""
lane_resume_init() {
  local q="${QPATH:-$1}" b="$BRIEFS" lbl dir
  case "$b" in /*|[A-Za-z]:*) ;; *) b="${PA_REPO_ROOT:-$(cd "$LANE_REG_HERE/../../.." && pwd)}/$b";; esac
  lbl="$(_lane_reg_label "$q" "$b" | tr -c 'A-Za-z0-9._-' '_')"
  dir="${PA_HOME:-$HOME/.pa}/lane-resume"
  mkdir -p "$dir" 2>/dev/null || return 0
  LANE_RESUME_FILE="$dir/$lbl.txt"; LANE_RESUME_DONE=""
  if [ "${LANE_RESUME:-0}" = 1 ] && [ "$(head -n 1 "$LANE_RESUME_FILE" 2>/dev/null | tr -d '\r')" = "queue=$q" ]; then
    LANE_RESUME_DONE="$(tail -n +2 "$LANE_RESUME_FILE" 2>/dev/null | tr -d '\r')"
  else
    printf 'queue=%s\n' "$q" > "$LANE_RESUME_FILE" 2>/dev/null || LANE_RESUME_FILE=""
  fi
  return 0
}
lane_resume_skip() { # $1 = brief; 0 = already completed before the restart
  [ "${LANE_RESUME:-0}" = 1 ] && [ -n "$LANE_RESUME_DONE" ] || return 1
  case $'\n'"$LANE_RESUME_DONE"$'\n' in *$'\n'"$1"$'\n'*) return 0;; esac
  return 1
}
lane_resume_mark() { # $1 = brief that ENDed without a FAIL verdict
  [ -n "$LANE_RESUME_FILE" ] || return 0
  printf '%s\n' "$1" >> "$LANE_RESUME_FILE" 2>/dev/null || true
  return 0
}

# Progress post (2026-11-09), called by emit_step in lane.sh / lane-v2.sh:
#   lane_post_step <task-id> <step-text> [--sub-worker-* flags...]
# Incident: two relaunched lanes bound to ALREADY-DONE tasks posted nothing for hours -- the ledger
# refuses task.progress on a task that is not running ("... is done; a background run's progress is
# accepted only while the task is running", exit 0, JSON on stdout) and the old call threw that away
# (>/dev/null 2>&1 || true). A failed or refused post is now appended to lane.status as
#   HH:MM:SS STEPFAIL task=<id> rc=<n> <first 200 chars of the output>
# (only when the message changes, so a refusing ledger cannot flood the file). Never fails the run.
# LANE_TELEMETRY_SCRIPT overrides the telemetry writer (tests).
lane_post_step() {
  local task="$1" step="$2"; shift 2
  # POSIX port (P1-6): repo-root-relative telemetry script; macOS has no `python`, python3 only.
  local script="${LANE_TELEMETRY_SCRIPT:-${PA_REPO_ROOT:-$(cd "$LANE_REG_HERE/../../.." && pwd)}/projects/voice-inbox/scripts/task_telemetry.py}" out rc=0 msg py=python
  command -v python >/dev/null 2>&1 || py=python3
  out="$($py "$script" --event task.progress --task "$task" --step "$step" "$@" 2>&1)" || rc=$?
  case "$out" in *'"ok": false'*|*'"ok":false'*) [ "$rc" -ne 0 ] || rc=1;; esac
  if [ "$rc" -ne 0 ]; then
    msg="$(printf '%s' "$out" | tr '\r\n' '  ' | cut -c1-200)"
    if [ "$msg" != "${LANE_STEPFAIL_LAST:-}" ]; then
      LANE_STEPFAIL_LAST="$msg"
      echo "$(date +%H:%M:%S) STEPFAIL task=$task rc=$rc $msg" >> "${STATUS:-/dev/null}"
    fi
  fi
  return 0
}
