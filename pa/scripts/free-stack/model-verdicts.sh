#!/usr/bin/env bash
set -u
# POSIX port (P1-6, 2026-11-25): shared verdict/probe-lock store under the PA_HOME env default.
VERDICTDIR="${PA_MODEL_VERDICT_DIR:-${PA_HOME:-$HOME/.pa-work}/scratch/model-verdicts}"
VERDICT_DEAD_DEFAULT=1800
VERDICT_ALIVE_TTL=600
VERDICT_RESET_CAP=7200
# operator 2026-11-11: quota-exhausted texts carry no reset time; 4h bench replaces the 30-min guess. Deliberately ABOVE the 7200 advertised-reset cap — the cap is for provider-advertised resets, not class defaults.
VERDICT_QUOTA_DEFAULT=14400
VERDICT_NOOUTPUT_STRIKES=3
VERDICT_NOOUTPUT_DEFAULT=14400
VERDICT_LOCK_STALE_FACTOR=300
mkdir -p "$VERDICTDIR" 2>/dev/null || true
verdict_key(){ printf '%s-%s' "$1" "$2" | tr '/:' '__'; }
advertised_reset_raw(){
  local logfile="$1"; [ -f "$logfile" ] || return 0
  local raw
  raw=$( { grep -iE '(retry after|reset.*in|will reset|resets in)' "$logfile" 2>/dev/null; grep -iE '(rate.*limit|too many requests|free usage limit|usage limit|quota)' "$logfile" 2>/dev/null; } | head -n1 | tr -d '"' | tr -d "'" | cut -c1-200)
  [ -z "$raw" ] && return 0
  if echo "$raw" | grep -qiE 'retry after[[:space:]]+([0-9]+)[[:space:]]*second'; then
    local s; s=$(echo "$raw" | sed -nE 's/.*retry after[[:space:]]+([0-9]+)[[:space:]]*second.*/\1/ip' | head -n1); [ -n "$s" ] && [ "$s" -ge 60 ] && [ "$s" -le 7200 ] && echo "$s" && return 0
  fi
  if echo "$raw" | grep -qiE '([0-9]+)[[:space:]]*seconds'; then
    local s; s=$(echo "$raw" | sed -nE 's/.*([0-9]+)[[:space:]]*seconds.*/\1/ip' | head -n1); [ -n "$s" ] && [ "$s" -ge 60 ] && [ "$s" -le 7200 ] && echo "$s" && return 0
  fi
  if echo "$raw" | grep -qiE '(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*minute'; then
    local m; m=$(echo "$raw" | sed -nE 's/.*(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*minute.*/\2/ip' | head -n1); [ -n "$m" ] && local sec=$((10#$m*60)) && [ $sec -ge 60 ] && [ $sec -le 7200 ] && echo $sec && return 0
  fi
  if echo "$raw" | grep -qiE '([0-9]+)[[:space:]]*minutes'; then
    local m; m=$(echo "$raw" | sed -nE 's/.*([0-9]+)[[:space:]]*minutes.*/\1/ip' | head -n1); [ -n "$m" ] && local sec=$((10#$m*60)) && [ $sec -ge 60 ] && [ $sec -le 7200 ] && echo $sec && return 0
  fi
  if echo "$raw" | grep -qiE '(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*hour'; then
    local h; h=$(echo "$raw" | sed -nE 's/.*(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*hour.*/\2/ip' | head -n1); [ -n "$h" ] && local sec=$((10#$h*3600)); echo $sec && return 0
  fi
  if echo "$raw" | grep -qiE '([0-9]+)[[:space:]]*hours'; then
    local h; h=$(echo "$raw" | sed -nE 's/.*([0-9]+)[[:space:]]*hours.*/\1/ip' | head -n1); [ -n "$h" ] && local sec=$((10#$h*3600)); echo $sec && return 0
  fi
  if echo "$raw" | grep -qiE '(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*h[[:space:]]*([0-9]+)[[:space:]]*m([^a-z]|$)'; then
    local chm cmm; chm=$(echo "$raw" | sed -nE 's/.*(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*h[[:space:]]*([0-9]+)[[:space:]]*m.*/\2/ip' | head -n1); cmm=$(echo "$raw" | sed -nE 's/.*(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*h[[:space:]]*([0-9]+)[[:space:]]*m.*/\3/ip' | head -n1); [ -n "$chm" ] && [ -n "$cmm" ] && local sechm=$((10#$chm*3600 + 10#$cmm*60)) && echo $sechm && return 0
  fi
  if echo "$raw" | grep -qiE '(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*h([^a-z]|$)'; then
    local ch; ch=$(echo "$raw" | sed -nE 's/.*(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*h.*/\2/ip' | head -n1); [ -n "$ch" ] && local sech=$((10#$ch*3600)) && echo $sech && return 0
  fi
  if echo "$raw" | grep -qiE '(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*m([^a-z]|$)'; then
    local cm; cm=$(echo "$raw" | sed -nE 's/.*(reset.*in|resets in)[[:space:]]+([0-9]+)[[:space:]]*m.*/\2/ip' | head -n1); [ -n "$cm" ] && local secm=$((10#$cm*60)) && [ $secm -ge 60 ] && echo $secm && return 0
  fi
  return 0
}
quota_exhausted_log(){
  # Hard-quota class (operator 2026-11-11): provider says the quota is gone but not when it
  # lifts ('Free usage limit reached', account-quota texts). Contrast: 'temporarily
  # rate-limited upstream, retry shortly' matches NONE of these and keeps the 30-min default.
  local logfile="$1"; [ -f "$logfile" ] || return 1
  grep -qiE '(free usage limit|FreeUsageLimitError|usage limit reached|quota exceeded|exceeded your quota|quota reached|individual quota|resource_exhausted|insufficient credits|insufficient balance)' "$logfile" 2>/dev/null
}
nooutput_strike(){
  # No-output class (operator 2026-11-11): N consecutive runs that ended with NO final
  # verdict demote the model for hours. No governor penalize — a no-output run is not
  # concurrency evidence (same rule as verdict_write_dead's no-$4 path).
  local key="$1"; local logfile="$2"; local sf="$VERDICTDIR/strikes-$key"; local n=1
  if [ -f "$sf" ]; then local prev=$(cat "$sf" 2>/dev/null | tr -cd '0-9'); case "$prev" in ''|*[!0-9]*) prev=0;; esac; n=$(( 10#$prev + 1 )); fi
  printf '%s\n' "$n" > "$sf" 2>/dev/null || true
  if [ "$n" -ge $VERDICT_NOOUTPUT_STRIKES ]; then
    local now=$(date +%s); local until=$((now+VERDICT_NOOUTPUT_DEFAULT)); local lastline=""
    [ -s "$logfile" ] && lastline=$(grep -v '^[[:space:]]*$' "$logfile" 2>/dev/null | tail -n1 | tr -d '"' | tr -d "'" | cut -c1-160)
    local tmp="$VERDICTDIR/.tmp.dead.$$.$RANDOM"
    printf '{"state":"dead","until":%s,"checked":%s,"reset":null,"writer":"nooutput-strikes","evidence":"%s consecutive runs with no final verdict; last: %s"}\n' "$until" "$now" "$n" "$lastline" > "$tmp" && mv "$tmp" "$VERDICTDIR/$key.json" || rm -f "$tmp"
    rm -f "$sf" 2>/dev/null || true
    return 0
  fi
  return 1
}
nooutput_clear(){ rm -f "$VERDICTDIR/strikes-$1" 2>/dev/null || true; }
verdict_write_dead(){
  local key="$1"; local logfile="$2"; local writer="$3"; local now=$(date +%s); local adv=$(advertised_reset_raw "$logfile"); local wait=$VERDICT_DEAD_DEFAULT
  if [ -n "$adv" ] && [ "$adv" -ge 60 ] 2>/dev/null; then if [ "$adv" -gt $VERDICT_RESET_CAP ]; then wait=$VERDICT_RESET_CAP; else wait=$adv; fi
  elif quota_exhausted_log "$logfile"; then wait=$VERDICT_QUOTA_DEFAULT; fi
  local until=$((now+wait)); local evline=$(grep -iE '(rate.*limit|too many requests|retry after|reset|quota|usage limit)' "$logfile" 2>/dev/null | head -n1 | tr -d '"' | tr -d "'" | cut -c1-200)
  # FP1 (2026-11-11): no rate-limit keyword line (e.g. Kaggle "posted no events yet") => fall back to
  # the LAST non-empty log line so a dead verdict never carries empty evidence for an existing log.
  if [ -z "$evline" ] && [ -s "$logfile" ]; then evline=$(grep -v '^[[:space:]]*$' "$logfile" 2>/dev/null | tail -n1 | tr -d '"' | tr -d "'" | cut -c1-200); fi
  [ -z "$evline" ] && evline=""
  local tmp="$VERDICTDIR/.tmp.dead.$$.$RANDOM"; local resetjson="null"; if [ -n "$adv" ] && [ "$adv" -ge 60 ] 2>/dev/null; then if [ "$adv" -gt $VERDICT_RESET_CAP ]; then resetjson=$VERDICT_RESET_CAP; else resetjson=$adv; fi; fi
  printf '{"state":"dead","until":%s,"checked":%s,"reset":%s,"writer":"%s","evidence":"%s"}\n' "$until" "$now" "$resetjson" "$writer" "$evline" > "$tmp" && mv "$tmp" "$VERDICTDIR/$key.json" || rm -f "$tmp"
  # Governor drop on the tag the caller CLAIMED ($4, the lane's $mtag — its per-CLI pooling for
  # kg*/dclaude). Absent/empty => NO governor write: a plain probe failure (timeout, malformed
  # reply) is not concurrency evidence, and pass 1's default-to-the-verdict-key penalize learned
  # into a tag no run claims (deep-recheck 2026-10-30 pass 2).
  [ -n "${4:-}" ] && command -v pa >/dev/null 2>&1 && pa model-cap --penalize "$4" >/dev/null 2>&1; true
}
verdict_write_alive(){
  local key="$1"; local writer="$2"; local now=$(date +%s); local until=$((now+VERDICT_ALIVE_TTL)); local tmp="$VERDICTDIR/.tmp.alive.$$.$RANDOM"
  printf '{"state":"alive","until":%s,"checked":%s,"reset":null,"writer":"%s","evidence":""}\n' "$until" "$now" "$writer" > "$tmp" && mv "$tmp" "$VERDICTDIR/$key.json" || rm -f "$tmp"
}
verdict_read(){
  local key="$1"; local f="$VERDICTDIR/$key.json"; [ -f "$f" ] || return 1; local now=$(date +%s); local line=$(cat "$f" 2>/dev/null | head -n1); [ -z "$line" ] && return 1
  if echo "$line" | grep -q '"state":"dead"'; then
    local until=$(echo "$line" | sed -nE 's/.*"until":([0-9]+).*/\1/p'); [ -z "$until" ] && return 1; [ "$until" -le "$now" ] && return 1
    local reset=$(echo "$line" | sed -nE 's/.*"reset":([0-9]+).*/\1/p'); [ -z "$reset" ] && reset="null"
    local writer=$(echo "$line" | sed -nE 's/.*"writer":"([^"]*)".*/\1/p'); [ -z "$writer" ] && writer="unknown"
    echo "dead $until $reset $writer"; return 0
  elif echo "$line" | grep -q '"state":"alive"'; then
    local until=$(echo "$line" | sed -nE 's/.*"until":([0-9]+).*/\1/p'); [ -z "$until" ] && return 1; [ "$until" -le "$now" ] && return 1
    echo "alive $until"; return 0
  else return 1; fi
}
verdict_dead_fresh(){ local key="$1"; local r=$(verdict_read "$key" 2>/dev/null) || return 1; echo "$r" | grep -q '^dead ' && { echo "$r" | awk '{print $2,$3,$4}'; return 0; } || return 1; }
verdict_alive_fresh(){ local key="$1"; local r=$(verdict_read "$key" 2>/dev/null) || return 1; echo "$r" | grep -q '^alive ' && return 0 || return 1; }
probe_lock_acquire(){ local key="$1"; local ldir="$VERDICTDIR/probing-$key"; mkdir "$ldir" 2>/dev/null || return 1; echo $$ > "$ldir/pid" 2>/dev/null; echo $(date +%s) > "$ldir/ts" 2>/dev/null; echo "${ASYNC_LANE_ID:-lane:unknown}" > "$ldir/writer" 2>/dev/null; return 0; }
probe_lock_wait_reuse(){
  local key="$1"; local ptime="$2"; local ldir="$VERDICTDIR/probing-$key"; local nowcur=$(date +%s)
  # check immediately
  local r=$(verdict_read "$key" 2>/dev/null); if [ $? -eq 0 ] && [ -n "$r" ]; then echo "$r"; return 0; fi
  if [ ! -d "$ldir" ]; then return 2; fi
  if [ -f "$ldir/pid" ]; then
    local opid=$(cat "$ldir/pid" 2>/dev/null)
    if [ -n "$opid" ] && [ "$opid" = $$ ]; then echo $(date +%s) > "$ldir/ts" 2>/dev/null; return 2; fi
    if [ -n "$opid" ] && [ "$opid" != $$ ]; then
      if ! kill -0 "$opid" 2>/dev/null; then
        rm -rf "$ldir" 2>/dev/null
        mkdir "$ldir" 2>/dev/null && echo $$ > "$ldir/pid" && echo $(date +%s) > "$ldir/ts" && echo "${ASYNC_LANE_ID:-lane:unknown}" > "$ldir/writer" && return 2
      fi
    fi
  fi
  if [ -f "$ldir/ts" ]; then
    local ots=$(cat "$ldir/ts" 2>/dev/null)
    if [ -n "$ots" ] && [ $((ots + VERDICT_LOCK_STALE_FACTOR)) -lt $(date +%s) ]; then
      rm -rf "$ldir" 2>/dev/null
      mkdir "$ldir" 2>/dev/null && echo $$ > "$ldir/pid" && echo $(date +%s) > "$ldir/ts" && echo "${ASYNC_LANE_ID:-lane:unknown}" > "$ldir/writer" && return 2
    fi
  fi
  local deadline=$((nowcur + 60))
  while [ $(date +%s) -le $deadline ]; do
    local r2=$(verdict_read "$key" 2>/dev/null); if [ $? -eq 0 ] && [ -n "$r2" ]; then echo "$r2"; return 0; fi
    if [ ! -d "$ldir" ]; then return 2; fi
    if [ -f "$ldir/pid" ]; then
      local opid2=$(cat "$ldir/pid" 2>/dev/null)
      if [ -n "$opid2" ] && [ "$opid2" != $$ ] && ! kill -0 "$opid2" 2>/dev/null; then
        rm -rf "$ldir" 2>/dev/null
        mkdir "$ldir" 2>/dev/null && echo $$ > "$ldir/pid" && echo $(date +%s) > "$ldir/ts" && echo "${ASYNC_LANE_ID:-lane:unknown}" > "$ldir/writer" && return 2
      fi
      if [ -n "$opid2" ] && [ "$opid2" = $$ ]; then echo $(date +%s) > "$ldir/ts" 2>/dev/null; return 2; fi
    fi
    if [ -f "$ldir/ts" ]; then
      local ots2=$(cat "$ldir/ts" 2>/dev/null)
      if [ -n "$ots2" ] && [ $((ots2 + VERDICT_LOCK_STALE_FACTOR)) -lt $(date +%s) ]; then
        rm -rf "$ldir" 2>/dev/null
        mkdir "$ldir" 2>/dev/null && echo $$ > "$ldir/pid" && echo $(date +%s) > "$ldir/ts" && echo "${ASYNC_LANE_ID:-lane:unknown}" > "$ldir/writer" && return 2
      fi
    fi
    sleep 15
  done
  return 1
}
probe_lock_release(){ local key="$1"; rm -rf "$VERDICTDIR/probing-$key" 2>/dev/null || true; }
verdict_bestreset(){
  local best=""
  for f in "$VERDICTDIR"/*.json; do [ -f "$f" ] || continue; local base=$(basename "$f" .json); local r=$(verdict_read "$base" 2>/dev/null) || continue; echo "$r" | grep -q '^dead ' || continue; local reset=$(echo "$r" | awk '{print $3}'); [ "$reset" = "null" ] && continue; [ "$reset" -le 300 ] 2>/dev/null || continue; if [ -z "$best" ] || [ "$reset" -lt "$best" ]; then best="$reset"; fi; done
  [ -n "$best" ] && echo "$best"
}
verdict_prune(){ find "$VERDICTDIR" -type f \( -name '*.json' -o -path '*probing-*/pid' -o -path '*probing-*/ts' -o -path '*probing-*/writer' -o -name 'strikes-*' \) -mmin +1440 -delete 2>/dev/null || true; find "$VERDICTDIR" -type d -name 'probing-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true; }
