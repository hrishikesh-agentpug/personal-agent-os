#!/usr/bin/env bash
# pa doctor — standalone repair launcher
# Usage: bash pa/scripts/doctor/doctor.sh [--probe-only [--head N]] [--ladder] [--dry-run] [--cli NAME --model ID] [--timeout SEC] [--report-dir DIR] [--app-json] [--json]
set -u

# Needs bash 4+ (associative arrays, mapfile). macOS ships 3.2: re-exec a newer bash when one
# is installed, else stop with a plain message instead of failing partway through.
if [ "${BASH_VERSINFO[0]:-0}" -lt 4 ]; then
  for _newer_bash in /opt/homebrew/bin/bash /usr/local/bin/bash; do
    if [ -x "$_newer_bash" ] && [ "$("$_newer_bash" -c 'echo "${BASH_VERSINFO[0]}"' 2>/dev/null)" -ge 4 ] 2>/dev/null; then
      exec "$_newer_bash" "${BASH_SOURCE[0]}" "$@"
    fi
  done
  echo "doctor.sh needs bash 4 or newer (found ${BASH_VERSION}); on macOS: brew install bash" >&2
  exit 2
fi

# Repo root derives from this script's own location (never a hardcoded machine
# path); cygpath keeps the same D:/-form the native children expect.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO_ROOT="$(cygpath -m "$REPO_ROOT" 2>/dev/null || printf '%s' "$REPO_ROOT")"
cd "$REPO_ROOT" || exit 2

# PA_HOME: the pa runtime dir (~/.pa by default, overridable — the same
# contract as pa's paths.ts). The app-facing result file for --app-json lands
# under $PA_HOME/voice-inbox/.
PA_HOME="${PA_HOME:-$HOME/.pa}"

# Configured local time "YYYY-MM-DD HH:MM:SS +HH:MM" — PA_TZ_OFFSET_MINUTES
# minutes east of UTC (same contract as pa/src/ist.ts); unset or invalid
# falls back to 0 = UTC. BSD date -v first, GNU date -d fallback, plain UTC
# last; the suffix is always the numeric offset, never a locale label.
configured_local_now() {
  local m="${PA_TZ_OFFSET_MINUTES:-0}" stamp sign='+' a
  local adj="$m" # NOT in the local line above: $m is still empty there
  [[ "$m" =~ ^-?[0-9]+$ ]] || m=0
  case "$adj" in -*) ;; *) adj="+$adj" ;; esac # BSD -v0M SETS the minute field; only a signed value adjusts
  if ! stamp=$(date -u -v"${adj}M" '+%Y-%m-%d %H:%M:%S' 2>/dev/null); then
    stamp=$(date -u -d "${m} minutes" '+%Y-%m-%d %H:%M:%S' 2>/dev/null) || stamp=$(date -u '+%Y-%m-%d %H:%M:%S')
  fi
  a=${m#-}
  [ "$m" -lt 0 ] 2>/dev/null && sign='-'
  printf '%s %s%02d:%02d' "$stamp" "$sign" $((a / 60)) $((a % 60))
}

PROBE_ONLY=0
LADDER=0
DRY_RUN=0
FORCE_CLI=""
FORCE_MODEL=""
TIMEOUT=5400
REPORT_DIR="$REPO_ROOT/scratch/doctor-reports"
JSON_OUTPUT=0
APP_JSON=0
HEAD_N=4

while [ $# -gt 0 ]; do
  case "$1" in
    --probe-only) PROBE_ONLY=1; shift;;
    --ladder) LADDER=1; shift;;
    --dry-run) DRY_RUN=1; shift;;
    --cli) FORCE_CLI="$2"; shift 2;;
    --model) FORCE_MODEL="$2"; shift 2;;
    --timeout) TIMEOUT="$2"; shift 2;;
    --report-dir) REPORT_DIR="$2"; shift 2;;
    --head) HEAD_N="$2"; shift 2;;
    --app-json) APP_JSON=1; shift;;
    --json) JSON_OUTPUT=1; shift;;
    --help)
      echo "bash pa/scripts/doctor/doctor.sh [--probe-only [--head N]] [--ladder] [--dry-run] [--cli NAME --model ID] [--timeout SEC] [--report-dir DIR] [--app-json] [--json]"
      exit 0;;
    *) echo "Unknown option: $1" >&2; exit 1;;
  esac
done

# Early exit if coreutils dirname is missing — would abort under set -u
if ! command -v dirname >/dev/null 2>&1; then
  echo "doctor: coreutils dirname not found on PATH — cannot run" >&2
  exit 1
fi

mkdir -p "$REPORT_DIR"

QUOTA_DIR="$PA_HOME/quota-state"
RATE_LIMIT_FILE="$PA_HOME/rate-limit-state.json"

ratelimited() { tail -n 40 "$1" | grep -qE "Rate limit exceeded|rate_limit_error|Too Many Requests|HTTP 429|status(Code)?[:= ]+429|[Qq]uota exceeded|[Ee]xceeded your [Qq]uota|[Qq]uota reached|[Ii]ndividual quota|[Ff]ree usage limit|[Ii]nsufficient (credits|balance)|FreeUsageLimitError|resource_exhausted|[Rr]eached (free )?(model )?rate limit|[Rr]ate[- ]limited|rate limit will reset|limit will reset in"; }

check_quota_file() {
  local file="$1"
  if [ ! -f "$file" ]; then
    echo "none"
    return
  fi
  local mtime_sec=$(stat -c %Y "$file" 2>/dev/null || stat -f %m "$file" 2>/dev/null)
  local now_sec=$(date +%s)
  if [ $((now_sec - mtime_sec)) -gt 86400 ]; then
    echo "stale"
    return
  fi
  local headroom=$(grep -o '"headroom"[[:space:]]*:[[:space:]]*[0-9.]*' "$file" | sed 's/.*:[[:space:]]*//')
  if [ -n "$headroom" ] && [ "$(awk -v h="$headroom" 'BEGIN{print (h ~ /^[0-9]+(\.[0-9]+)?$/ && h+0 < 0.05) ? 1 : 0}')" = "1" ]; then
    echo "low"
    return
  fi
  echo "ok"
}

check_cooldown() {
  local worker="$1"
  if [ ! -f "$RATE_LIMIT_FILE" ]; then
    echo "none"
    return
  fi
  local cooldown=$(grep -o "\"$worker\"[[:space:]]*:[[:space:]]*{[^}]*\"cooldown_until\"[[:space:]]*:[[:space:]]*[0-9]*" "$RATE_LIMIT_FILE" | sed 's/.*"cooldown_until"[[:space:]]*:[[:space:]]*//')
  if [ -n "$cooldown" ] && [ "$cooldown" -gt "$(date +%s)" ]; then
    echo "cooldown"
    return
  fi
  echo "none"
}

build_ladder() {
  local ladder=()
  ladder+=("zclaude|-|cmd //c zclaude -p \"<PROMPT>\" --dangerously-skip-permissions")
  ladder+=("agy|-|agy -p \"<PROMPT>\" --dangerously-skip-permissions")
  ladder+=("dclaude|swe2|cmd //c dclaude --swe2 -p \"<PROMPT>\" --dangerously-skip-permissions")
  ladder+=("codex|-|codex exec --dangerously-bypass-approvals-and-sandbox \"<PROMPT>\"")

  # Chain generation is primary (no-defaults wave, 2026-10-29): gen-chains.mjs
  # derives VERIFIERS/BUILDERS from the model catalog + operator prefs; the
  # frozen chains.sh is the fail-open floor when generation fails or is empty.
  _gen="$(node "$REPO_ROOT/pa/scripts/free-stack/gen-chains.mjs" 2>/dev/null)" && [ -n "$_gen" ] && eval "$_gen" || . "pa/scripts/free-stack/chains.sh"
  for c in ${BUILDERS:-}; do
    cli=${c%%:*}
    model=${c#*:}
    ladder+=("$cli|$model|$cli $model \"<PROMPT>\"")
  done
  ladder+=("kgzclaude|glm|cmd //c kgzclaude -p \"<PROMPT>\" --dangerously-skip-permissions")
  ladder+=("kgqclaude|qwen|cmd //c kgqclaude -p \"<PROMPT>\" --dangerously-skip-permissions")
  # The generator emits VERIFIERS/BUILDERS only (chains.sh also defined
  # KILO_DISCOVER) — tolerate its absence under `set -u` on the generator path.
  for c in ${KILO_DISCOVER:-}; do
    cli=${c%%:*}
    model=${c#*:}
    ladder+=("$cli|$model|$cli $model \"<PROMPT>\"")
  done

  # Dedupe on cli|model — chains.sh's BUILDERS tail already carries the kg
  # pair and KILO_DISCOVER, so the explicit appends above re-add them; probing
  # a duplicate would burn a second live probe slot on the same worker.
  local -A seen=()
  local out=()
  local e
  for e in "${ladder[@]}"; do
    local key="${e%|*}"
    if [ -z "${seen[$key]+x}" ]; then
      seen[$key]=1
      out+=("$e")
    fi
  done

  printf '%s\n' "${out[@]}"
}

npm_cli_path() { # $1 = cli; PATH first, then the npm global prefix (extensionless shim, else .cmd); never a literal drive path
  local p pre; p="$(command -v "$1" 2>/dev/null)"; if [ -n "$p" ]; then printf '%s' "$p"; return 0; fi
  pre="$(npm config get prefix 2>/dev/null)"; if command -v cygpath >/dev/null 2>&1; then pre="$(cygpath -u "$pre" 2>/dev/null || printf '%s' "$pre")"; fi
  if [ -e "$pre/$1" ]; then printf '%s' "$pre/$1"; else printf '%s' "$pre/$1.cmd"; fi
}
get_probe_timeout() {
  case "$1" in
    opencode) echo 420;;
    kilo) echo 300;;
    kgzclaude|kgqclaude) echo 180;;
    *) echo 180;;
  esac
}

invoke_probe() {
  local cli="$1"
  local model="$2"
  local prompt="$3"
  local log="$4"
  local timeout="$5"
  case "$cli" in
    zclaude) timeout "$timeout" cmd //c zclaude -p "$prompt" --dangerously-skip-permissions > "$log" 2>&1;;
    agy) timeout "$timeout" agy -p "$prompt" --dangerously-skip-permissions > "$log" 2>&1;;
    dclaude) timeout "$timeout" cmd //c dclaude --swe2 -p "$prompt" --dangerously-skip-permissions > "$log" 2>&1;;
    codex) timeout "$timeout" codex exec --dangerously-bypass-approvals-and-sandbox "$prompt" > "$log" 2>&1;;
    opencode) timeout "$timeout" "$(npm_cli_path opencode)" run --auto -m "$model" "$prompt" > "$log" 2>&1;;
    kilo) timeout "$timeout" "$(npm_cli_path kilo)" run --auto -m "$model" "$prompt" > "$log" 2>&1;;
    kgzclaude|kgqclaude) timeout "$timeout" cmd //c "$cli" -p "$prompt" --dangerously-skip-permissions < /dev/null > "$log" 2>&1;;
    *) return 1;;
  esac
}

probe_candidate() {
  local cli="$1"
  local model="$2"
  local invocation="$3"
  local quota_file="$QUOTA_DIR/$cli.json"
  local quota_status=$(check_quota_file "$quota_file")
  local cooldown_status=$(check_cooldown "$cli")

  if [ "$quota_status" = "low" ]; then
    echo "quota"
    return
  fi
  if [ "$cooldown_status" = "cooldown" ]; then
    echo "cooldown"
    return
  fi

  local probe_log=$(mktemp)
  local ptimeout=$(get_probe_timeout "$cli")
  if invoke_probe "$cli" "$model" "Reply with exactly: PROBE_OK" "$probe_log" "$ptimeout"; then
    if grep -aq PROBE_OK "$probe_log" && ! ratelimited "$probe_log"; then
      rm -f "$probe_log"
      echo "alive"
      return
    fi
  fi
  rm -f "$probe_log"
  echo "skip"
}

run_ladder_json() {
  local ladder_output=$(build_ladder)
  local json_array="["
  local first=1
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    IFS='|' read -r cli model invocation <<< "$entry"
    if [ $first -eq 1 ]; then first=0; else json_array+=","; fi
    local quota_file="$QUOTA_DIR/$cli.json"
    local quota_status=$(check_quota_file "$quota_file")
    local cooldown_status=$(check_cooldown "$cli")
    local combined_status="$quota_status"
    if [ "$cooldown_status" = "cooldown" ]; then
      combined_status="cooldown"
    fi
    json_array+="{\"cli\":\"$cli\",\"model\":\"$model\",\"quota\":\"$combined_status\"}"
  done <<< "$ladder_output"
  json_array+="]"
  echo "{\"ladder\":$json_array}"
}

run_probe_only_json() {
  local ladder_output=$(build_ladder)
  mapfile -t ladder_lines <<< "$ladder_output"
  local json_array="["
  local first=1
  local alive_count=0
  local limit=$HEAD_N
  for entry in "${ladder_lines[@]}"; do
    [ -z "$entry" ] && continue
    [ $limit -eq 0 ] && break
    IFS='|' read -r cli model invocation <<< "$entry"
    if [ $first -eq 1 ]; then first=0; else json_array+=","; fi
    local quota_file="$QUOTA_DIR/$cli.json"
    local quota_status=$(check_quota_file "$quota_file")
    local cooldown_status=$(check_cooldown "$cli")
    local combined_status="$quota_status"
    if [ "$cooldown_status" = "cooldown" ]; then
      combined_status="cooldown"
    fi
    local probe_result="skip"
    local reason=""
    if [ "$combined_status" = "low" ]; then
      reason="quota"
    elif [ "$combined_status" = "cooldown" ]; then
      reason="cooldown"
    else
      probe_result=$(probe_candidate "$cli" "$model" "$invocation")
      if [ "$probe_result" = "alive" ]; then
        alive_count=$((alive_count + 1))
        reason=""
      else
        reason="probe failed"
      fi
    fi
    json_array+="{\"cli\":\"$cli\",\"model\":\"$model\",\"quota\":\"$combined_status\",\"probe\":\"$probe_result\""
    if [ -n "$reason" ]; then
      json_array+=",\"reason\":\"$reason\""
    fi
    json_array+="}"
    limit=$((limit - 1))
  done
  json_array+="]"
  echo "{\"ladder\":$json_array}"
  [ $alive_count -gt 0 ] && exit 0 || exit 3
}

run_ladder_text() {
  local ladder_output=$(build_ladder)
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    IFS='|' read -r cli model invocation <<< "$entry"
    local quota_file="$QUOTA_DIR/$cli.json"
    local quota_status=$(check_quota_file "$quota_file")
    local cooldown_status=$(check_cooldown "$cli")
    local combined_status="$quota_status"
    if [ "$cooldown_status" = "cooldown" ]; then
      combined_status="cooldown"
    fi
    echo "$cli $model: $combined_status"
  done <<< "$ladder_output"
}

run_probe_only_text() {
  local ladder_output=$(build_ladder)
  mapfile -t ladder_lines <<< "$ladder_output"
  local alive_count=0
  local limit=$HEAD_N
  for entry in "${ladder_lines[@]}"; do
    [ -z "$entry" ] && continue
    [ $limit -eq 0 ] && break
    IFS='|' read -r cli model invocation <<< "$entry"
    local quota_file="$QUOTA_DIR/$cli.json"
    local quota_status=$(check_quota_file "$quota_file")
    local cooldown_status=$(check_cooldown "$cli")
    local combined_status="$quota_status"
    if [ "$cooldown_status" = "cooldown" ]; then
      combined_status="cooldown"
    fi
    local probe_result="skip"
    local reason=""
    if [ "$combined_status" = "low" ]; then
      reason="quota"
    elif [ "$combined_status" = "cooldown" ]; then
      reason="cooldown"
    else
      probe_result=$(probe_candidate "$cli" "$model" "$invocation")
      if [ "$probe_result" = "alive" ]; then
        alive_count=$((alive_count + 1))
      else
        reason="probe failed"
      fi
    fi
    if [ -n "$reason" ]; then
      echo "$cli $model: $probe_result ($reason)"
    else
      echo "$cli $model: $probe_result"
    fi
    limit=$((limit - 1))
  done
  [ $alive_count -gt 0 ] && exit 0 || exit 3
}

# --- --app-json: the app button's battery (wp3 reconciliation, 2026-10-26) ------
# Runs the deterministic probe battery (quota/cooldown screens + head-limited
# live probes — the same battery --probe-only runs), then writes the settled
# voice-inbox reader's exact result shape to $PA_HOME/voice-inbox/doctor-result.json
# ATOMICALLY (tmp+rename), plus a markdown battery report (## PLAIN SUMMARY
# under the title, a single final VERDICT line) to REPORT_DIR. Verdict mapping
# is conservative. An outage verdict needs a live probe to have been sent: the
# helper line-up comes from build_ladder, which comes back empty when the engine
# itself is broken (2026-12-01: bash started without coreutils on PATH built no
# line-up, probed nothing, and the app card said no helper had responded):
#   line-up could not be built      -> Blocked, exit 1 (engine failure, not an outage)
#   every candidate quota/cooldown  -> Problems (nothing was asked; untestable now)
#   probes ran, no worker responded -> Problems (unfixable by routing)
#   some probes failed, >=1 alive   -> Warnings (degraded but running)
#   alive, rest only quota/cooldown -> OK (the fleet routes around them itself)
#   every probed worker alive       -> Healthy
# Never launches the LLM deep pass — the battery IS the health assessment; the
# existing modes remain the way to run that. Every run is bounded by the probe
# timeouts of the first HEAD_N candidates.

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\r\n'
}

run_app_json_battery() {
  local ladder_output=$(build_ladder)
  mapfile -t ladder_lines <<< "$ladder_output"
  local alive_count=0 fail_count=0 soft_count=0
  local limit=$HEAD_N
  local checks_json=""
  local md_rows=""
  local first=1

  for entry in "${ladder_lines[@]}"; do
    [ -z "$entry" ] && continue
    [ $limit -eq 0 ] && break
    IFS='|' read -r cli model invocation <<< "$entry"

    local quota_file="$QUOTA_DIR/$cli.json"
    local quota_status=$(check_quota_file "$quota_file")
    local cooldown_status=$(check_cooldown "$cli")
    local combined_status="$quota_status"
    if [ "$cooldown_status" = "cooldown" ]; then
      combined_status="cooldown"
    fi

    local passed=0 detail=""
    if [ "$combined_status" = "low" ]; then
      soft_count=$((soft_count + 1))
      detail="is out of quota for now; the system uses other workers meanwhile"
    elif [ "$combined_status" = "cooldown" ]; then
      soft_count=$((soft_count + 1))
      detail="is resting after a busy spell; the system uses other workers meanwhile"
    else
      local probe_result=$(probe_candidate "$cli" "$model" "$invocation")
      if [ "$probe_result" = "alive" ]; then
        alive_count=$((alive_count + 1))
        passed=1
        detail="responded normally to a routine check"
      else
        fail_count=$((fail_count + 1))
        detail="did not respond to a routine check"
      fi
    fi

    if [ $first -eq 1 ]; then first=0; else checks_json+=","; fi
    local passed_json=false
    [ $passed -eq 1 ] && passed_json=true
    checks_json+="{\"name\":\"$(json_escape "$cli") worker\",\"passed\":$passed_json,\"detail\":\"$(json_escape "$detail")\"}"
    md_rows+="| $cli worker | $([ $passed -eq 1 ] && echo pass || echo FAIL) | $detail |"$'\n'
    limit=$((limit - 1))
  done

  local verdict summary report_verdict
  # Live probes this run actually sent. A worker-outage verdict needs at least
  # one: with none sent, "no helper responded" would be a false claim.
  local probed_count=$((alive_count + fail_count))
  # 1 only when the engine itself failed (no helper line-up could be built).
  local exit_code=0

  if [ -z "$ladder_output" ]; then
    # Engine failure: the line-up could not be built, so no probe was sent.
    # Never reported as a worker outage. checks_json holds array ELEMENTS (the
    # writer adds the brackets), so "no checks" is the empty string.
    checks_json=""
    verdict="BLOCKED"
    summary="The check could not run its helper probes, so this is not a helper outage. Running the check again is the best next step."
    report_verdict="VERDICT: BLOCKED — could not investigate"
    exit_code=1
  elif [ $probed_count -eq 0 ]; then
    # Every candidate was skipped for quota or cooldown: nothing was asked.
    verdict="Problems"
    summary="None of the helpers this check looks at could be tested just now: all are resting after a busy spell or low on quota, so requests may not go through until they recover. Running this check again in a little while is the best next step."
    report_verdict="VERDICT: BLOCKED — could not investigate"
  elif [ $alive_count -eq 0 ]; then
    verdict="Problems"
    summary="None of the AI helpers responded to a routine check, so requests may not go through right now. Running this check again in a little while is the best next step."
    report_verdict="VERDICT: BLOCKED — could not investigate"
  elif [ $fail_count -gt 0 ]; then
    verdict="Warnings"
    summary="Some AI helpers did not respond, but others are working, so things keep running. Worth keeping an eye on."
    report_verdict="VERDICT: DEGRADED — problems remain that need the operator"
  elif [ $soft_count -gt 0 ]; then
    verdict="OK"
    summary="Everything is working. A few helpers needed a rest or had run low, and the system switched to the healthy ones on its own."
    report_verdict="VERDICT: FIXED — all found problems fixed"
  else
    verdict="Healthy"
    summary="Everything is working normally. Nothing needs your attention."
    report_verdict="VERDICT: HEALTHY — no current problems"
  fi

  local vi_dir="$PA_HOME/voice-inbox"
  mkdir -p "$vi_dir"
  local result_file="$vi_dir/doctor-result.json"
  local tmp_file="$result_file.$$"
  if ! printf '{"verdict":"%s","summary":"%s","checks":[%s]}\n' \
      "$(json_escape "$verdict")" "$(json_escape "$summary")" "$checks_json" > "$tmp_file"; then
    rm -f "$tmp_file"
    echo "app-json: could not write $tmp_file" >&2
    return 1
  fi
  mv -f "$tmp_file" "$result_file"

  local now_local=$(configured_local_now)
  local report_file="$REPORT_DIR/report-$(date -u +%Y%m%dT%H%M%SZ)-battery.md"
  {
    echo "# Doctor battery report — $now_local"
    echo
    echo "## PLAIN SUMMARY"
    echo
    echo "$summary"
    echo
    echo "## FINDINGS"
    echo
    echo "| Check | Result | Detail |"
    echo "|---|---|---|"
    printf '%s' "$md_rows"
    echo
    echo "$report_verdict"
  } > "$report_file"

  echo "APP RESULT: $result_file"
  echo "BATTERY REPORT: $report_file"
  return $exit_code
}

if [ $LADDER -eq 1 ]; then
  if [ $JSON_OUTPUT -eq 1 ]; then
    run_ladder_json
  else
    run_ladder_text
  fi
  exit 0
fi

if [ $PROBE_ONLY -eq 1 ]; then
  if [ $JSON_OUTPUT -eq 1 ]; then
    run_probe_only_json
  else
    run_probe_only_text
  fi
  exit 0
fi

if [ $APP_JSON -eq 1 ]; then
  run_app_json_battery
  exit $?
fi

if [ -n "$FORCE_CLI" ] && [ -n "$FORCE_MODEL" ]; then
  ladder_entries=("$FORCE_CLI|$FORCE_MODEL|$FORCE_CLI $FORCE_MODEL \"<PROMPT>\"")
else
  mapfile -t ladder_entries < <(build_ladder)
fi

chosen_cli=""
chosen_model=""
chosen_invocation=""

for entry in "${ladder_entries[@]}"; do
  IFS='|' read -r cli model invocation <<< "$entry"
  if [ -n "$FORCE_CLI" ] && [ "$cli" != "$FORCE_CLI" ]; then
    continue
  fi
  probe_result=$(probe_candidate "$cli" "$model" "$invocation")
  if [ "$probe_result" = "alive" ]; then
    chosen_cli="$cli"
    chosen_model="$model"
    chosen_invocation="$invocation"
    break
  fi
done

if [ -z "$chosen_cli" ]; then
  echo "No alive candidate found" >&2
  exit 1
fi

if [ $DRY_RUN -eq 1 ]; then
  echo "Would launch: $chosen_cli $chosen_model"
  exit 0
fi

DATE_IST=$(configured_local_now)
REPORT_FILE="$REPORT_DIR/report-$(date -u +%Y%m%dT%H%M%SZ).md"
CODE_FIX_POLICY="CODE FIXES: only small, targeted fixes to files no other session has claimed (check pa claims first); for anything structural, diagnose in the report and stop."

PROMPT_FILE="pa/scripts/doctor/doctor-prompt.md"
if [ ! -f "$PROMPT_FILE" ]; then
  echo "Prompt file not found: $PROMPT_FILE" >&2
  exit 1
fi
PROMPT_CONTENT=$(cat "$PROMPT_FILE")
PROMPT_CONTENT=${PROMPT_CONTENT//\{\{DATE_IST\}\}/$DATE_IST}
PROMPT_CONTENT=${PROMPT_CONTENT//\{\{REPORT_PATH\}\}/$REPORT_FILE}
PROMPT_CONTENT=${PROMPT_CONTENT//\{\{CODE_FIX_POLICY\}\}/$CODE_FIX_POLICY}
PROMPT_CONTENT=${PROMPT_CONTENT//\{\{PA_HOME\}\}/$PA_HOME}
PROMPT_CONTENT=${PROMPT_CONTENT//\{\{REPO_ROOT\}\}/$REPO_ROOT}

RUN_LOG="$REPORT_DIR/run-$(date -u +%Y%m%dT%H%M%SZ)-$chosen_cli.log"

case "$chosen_cli" in
  zclaude) timeout "$TIMEOUT" cmd //c zclaude -p "$PROMPT_CONTENT" --dangerously-skip-permissions > "$RUN_LOG" 2>&1;;
  agy) timeout "$TIMEOUT" agy -p "$PROMPT_CONTENT" --dangerously-skip-permissions > "$RUN_LOG" 2>&1;;
  dclaude)
    LOCK="$REPO_ROOT/scratch/lane-dclaude.lock"
    mkdir "$LOCK" 2>/dev/null || { echo "Could not acquire dclaude lock" >&2; exit 1; }
    timeout "$TIMEOUT" cmd //c dclaude --swe2 -p "$PROMPT_CONTENT" --dangerously-skip-permissions > "$RUN_LOG" 2>&1
    rmdir "$LOCK" 2>/dev/null;;
  codex) timeout "$TIMEOUT" codex exec --dangerously-bypass-approvals-and-sandbox "$PROMPT_CONTENT" > "$RUN_LOG" 2>&1;;
  opencode) timeout "$TIMEOUT" "$(npm_cli_path opencode)" run --auto -m "$chosen_model" "$PROMPT_CONTENT" > "$RUN_LOG" 2>&1;;
  kilo) timeout "$TIMEOUT" "$(npm_cli_path kilo)" run --auto -m "$chosen_model" "$PROMPT_CONTENT" > "$RUN_LOG" 2>&1;;
  kgzclaude|kgqclaude)
    for k in 1 2 3; do
      KSLOT="$REPO_ROOT/scratch/lane-kg.slot$k"
      if mkdir "$KSLOT" 2>/dev/null; then break; fi
      KSLOT=""
    done
    [ -z "$KSLOT" ] && { echo "All kgclaude slots busy" >&2; exit 1; }
    timeout "$TIMEOUT" cmd //c "$chosen_cli" -p "$PROMPT_CONTENT" --dangerously-skip-permissions < /dev/null > "$RUN_LOG" 2>&1
    rmdir "$KSLOT" 2>/dev/null;;
  *) echo "Unknown cli: $chosen_cli" >&2; exit 1;;
esac

if [ -f "$REPORT_FILE" ] && tail -n 1 "$REPORT_FILE" | grep -q "^VERDICT:"; then
  echo "DOCTOR REPORT: $REPORT_FILE"
  exit 0
else
  echo "DOCTOR FAILED: $chosen_cli — see $RUN_LOG" >&2
  exit 1
fi