#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# Lane-cancel contract (2026-11-25 incident: a cancelled lane left partial edits with no REPORT, no
# status line, no event, and a registry record reading 'done'). Runs the REAL lane.sh with a fake
# `pa` first on PATH, inside a scratch git repo. Portable: macOS (bash 3.2) and Git Bash.
#   K1  TERM to the process group        -> exit 143 + REPORT / STATUS / registry / event
#   K2  TERM to the lane pid only        -> same, within 10 s
#   K3  REPORT already has content       -> preserved, cancel section appended
#   K5  K2 with a `timeout` on PATH      -> same (the GNU-timeout branch must not defer the trap)
#   K6  INT between briefs               -> exit 130, finished REPORT untouched
#   K7  K2 during the shared-probe wait  -> prompt too
#   K8  that wait, no signal             -> the other lane's verdict is still reused
# LANE_UNDER_TEST=<path to a lane.sh> runs the same asserts against another runner (negative control:
# an unpatched lane.sh must FAIL). Runtime ~1 min.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LANE_UNDER_TEST="${LANE_UNDER_TEST:-$HERE/lane.sh}"
[ -f "$LANE_UNDER_TEST" ] || { echo "FAIL: no lane at $LANE_UNDER_TEST"; exit 1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/lane-cancel.XXXXXX")" || exit 1
T="$(cd "$T" && pwd -P)"
LPID=""
cleanup() { [ -n "$LPID" ] && kill -KILL -- "-$LPID" 2>/dev/null; rm -rf "$T" 2>/dev/null; }
trap cleanup EXIT
TASK=vi-0000000000ab
mkdir -p "$T/bin" "$T/shim"

cat > "$T/bin/pa" <<'FAKE'
#!/usr/bin/env bash
# `hop`: answers the probe; the "build" edits one repo file then hangs (FAKE_MODE=pass: finishes).
[ "${1:-}" = hop ] || exit 0
args=("$@"); n=${#args[@]}; log=""; i=0
while [ $i -lt $((n-1)) ]; do [ "${args[$i]}" = "--log" ] && log="${args[$((i+1))]}"; i=$((i+1)); done
if [ "${args[$((n-1))]}" = "Reply with exactly: PROBE_OK" ]; then printf 'PROBE_OK\n' > "$log"; exit 0; fi
if [ "${FAKE_MODE:-hang}" = pass ]; then
  mkdir -p "$PA_REPO_ROOT/plans"; printf 'fixture report\n' > "$PA_REPO_ROOT/plans/B1-REPORT.md"
  printf 'VERDICT: PASS\n' > "$log"; exit 0
fi
mkdir -p "$PA_REPO_ROOT/src"; echo partial > "$PA_REPO_ROOT/src/touched-by-build.txt"
sleep 120 &
echo "$$ $!" > "$FAKE_PIDS"
wait
FAKE
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/opencode"   # the posix runner skips a CLI absent from PATH
printf '#!/usr/bin/env bash\nshift\nexec "$@"\n' > "$T/shim/timeout"
printf 'print("{\\"ok\\": true}")\n' > "$T/telemetry.py"     # never the real ledger writer
chmod +x "$T/bin/pa" "$T/bin/opencode" "$T/shim/timeout"

FAILS=0; CASE=""
check() { # $1 = description, rest = command that must succeed
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "  ok   $CASE $d"; else echo "  FAIL $CASE $d"; FAILS=$((FAILS+1)); fi
}
last_line_is() { [ "$(tail -n 1 "$1" 2>/dev/null)" = "$2" ]; }
cancel_section() { sed -n '/^## Cancelled$/,$p' "$REPORT" 2>/dev/null; }
section_has() { cancel_section | grep -qF -- "$1"; }
section_lacks() { cancel_section | grep -q . && ! section_has "$1"; }
registry_is_cancelled() {
  node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")).k;
    process.exit(r && r.state==="cancelled" && r.outcome==="cancelled" && r.finishedAt ? 0 : 1)' < "$D/pahome/lane-launches.json"
}
no_queue_done() { ! grep -q 'QUEUE DONE' "$D/logs-$CASE/lane.status"; }
cli_gone() { # the fake CLI and the process it spawned (pids it recorded) are both dead
  local p i=0
  for p in $(cat "$D/cli.pids" 2>/dev/null); do while kill -0 "$p" 2>/dev/null; do [ $i -ge 20 ] && return 1; sleep 0.1; i=$((i+1)); done; done
}

setup() { # $1 = case name
  CASE="$1"; D="$T/$1"; R="$D/repo"; REPORT="$R/plans/B1-REPORT.md"
  mkdir -p "$D/briefs" "$D/pahome" "$R/pa/scripts/free-stack"
  cp "$HERE"/*.sh "$HERE"/*.mjs "$R/pa/scripts/free-stack/"
  cp "$LANE_UNDER_TEST" "$R/pa/scripts/free-stack/lane.sh"
  git -C "$R" init -q && git -C "$R" add -A \
    && git -C "$R" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm base || exit 1
  echo mine > "$R/preexisting.txt"   # dirty before the brief started: must NOT be listed
  printf '# B1\n\nREPORT: `plans/B1-REPORT.md`\n' > "$D/briefs/B1.md"
  printf 'BUILDERS="opencode:fake/model-1"\nVERIFIERS="opencode:fake/model-1"\n' > "$D/chains.sh"
  printf 'B1\n' > "$D/queue.txt"
}
launch() { # [$1 = extra PATH dir]; the lane leads its own process group (set -m)
  local path="$T/bin:$PATH"; [ -n "${1:-}" ] && path="$1:$path"
  set -m
  env -u LANE_PICK -u LANE_RESUME -u LANE_CONVERSATION_ID -u PA_MODEL_CONCURRENCY \
    PATH="$path" PA_REPO_ROOT="$R" PA_HOME="$D/pahome" BRIEFS_DIR="$D/briefs" LANE_LOG_DIR="$D/logs-$CASE" \
    LANE_CHAINS="$D/chains.sh" LANE_QUEUE_LOCK_DIR="$D/qlock" LANE_FILELOCK_DIR="$D/filelocks" \
    PA_MODEL_VERDICT_DIR="$D/verdicts" LANE_TELEMETRY_SCRIPT="$T/telemetry.py" \
    LANE_TASK_ID="$TASK" LANE_REGISTER=1 LANE_LABEL=k FAKE_MODE="${FAKE_MODE:-hang}" FAKE_PIDS="$D/cli.pids" \
    bash "$R/pa/scripts/free-stack/lane.sh" "$D/queue.txt" </dev/null >"$D/lane.out" 2>&1 &
  LPID=$!
  set +m
}
wait_for() { # $1 = grep pattern in lane.status, $2 = optional file that must exist too
  local i=0
  while ! { grep -q "$1" "$D/logs-$CASE/lane.status" 2>/dev/null && [ -e "${2:-$D}" ]; }; do
    [ $i -ge 300 ] && { check "reached '$1'" false; cat "$D/logs-$CASE/lane.status" "$D/lane.out" 2>/dev/null; return 1; }
    sleep 0.2; i=$((i+1))
  done
}
signal_and_wait() { # $1 = signal, $2 = group|pid, $3 = wanted exit code
  local target="$LPID" start; [ "$2" = group ] && target="-$LPID"
  start=$(date +%s); kill "-$1" -- "$target"
  while kill -0 "$LPID" 2>/dev/null && [ $(( $(date +%s) - start )) -lt 10 ]; do sleep 0.2; done
  if kill -0 "$LPID" 2>/dev/null; then check "lane exited within 10 s" false; kill -KILL -- "-$LPID" 2>/dev/null; else check "lane exited within 10 s" true; fi
  wait "$LPID" 2>/dev/null; local rc=$?
  check "exit code $3 (got $rc)" [ "$rc" = "$3" ]
  [ "${FAKE_MODE:-hang}" = pass ] || { check "child CLI was started" [ -s "$D/cli.pids" ]; check "child CLI and its subprocess killed" cli_gone; }
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
}
common_asserts() { # $1 = event note, $2 = STATUS brief field
  check "STATUS has CANCELLED $2" grep -qE "^[0-9:]{8} CANCELLED $2 — lane stopped by signal [A-Z]+; partial edits may remain: [0-9]+ path" "$D/logs-$CASE/lane.status"
  check "registry record is cancelled" registry_is_cancelled
  check "failed event $1" grep -qF "\"note\":\"$1\"" "$D/pahome/observations/dispatch-lane-logs-$(printf '%s' "$CASE" | tr 'A-Z' 'a-z').jsonl"
  check "failed event carries this checkout's repo slug" grep -qE "\"repo\":\"repo\".*\"note\":\"$1\"" "$D/pahome/observations/dispatch-lane-logs-$(printf '%s' "$CASE" | tr 'A-Z' 'a-z').jsonl"
  check "no QUEUE DONE" no_queue_done
  check "queue lock released" [ ! -e "$D/qlock" -o -z "$(ls -A "$D/qlock" 2>/dev/null)" ]
}
mid_build_case() { # $1 = name, $2 = group|pid, $3 = extra PATH dir, $4 = prior REPORT text
  setup "$1"
  [ -n "${4:-}" ] && { mkdir -p "$R/plans"; printf '%s' "$4" > "$REPORT"; }
  launch "${3:-}"
  wait_for 'START B1' "$D/cli.pids" || { kill -KILL -- "-$LPID" 2>/dev/null; LPID=""; return; }
  signal_and_wait TERM "$2" 143
  check "REPORT ends 'VERDICT: FAIL cancelled'" last_line_is "$REPORT" "VERDICT: FAIL cancelled"
  check "REPORT warns of partial edits" section_has "Partial edits may remain — not verified, not committed."
  check "REPORT names the signal" section_has "signal TERM"
  check "REPORT lists the touched path" section_has "src/touched-by-build.txt"
  check "REPORT omits the pre-existing change" section_lacks "preexisting.txt"
  check "STATUS counts 1 changed path" grep -q 'partial edits may remain: 1 path' "$D/logs-$CASE/lane.status"
  check "file locks released" [ -z "$(ls -A "$D/filelocks" 2>/dev/null)" ]
  check "model slot released" [ -z "$(ls -A "$D/pahome/model-concurrency-slots" 2>/dev/null)" ]
  common_asserts "failed:$TASK:B1" B1
}

echo "K1: TERM to the process group";  mid_build_case K1 group
echo "K2: TERM to the lane pid only";  mid_build_case K2 pid
echo "K3: existing REPORT content";    mid_build_case K3 group "" $'# earlier work\nkeep this line (no trailing newline)'
check "earlier REPORT content preserved" [ "$(head -n 2 "$REPORT" 2>/dev/null)" = $'# earlier work\nkeep this line (no trailing newline)' ]
echo "K5: pid-only TERM with timeout on PATH"; mid_build_case K5 pid "$T/shim"

echo "K6: INT between briefs"
setup K6; FAKE_MODE=pass; launch
if wait_for 'END   B1'; then
  sleep 3   # past the END bookkeeping, inside the 30 s pause
  signal_and_wait INT pid 130
  check "finished REPORT untouched" [ "$(cat "$REPORT")" = "fixture report" ]
  check "STATUS counts 0 paths" grep -q 'partial edits may remain: 0 path' "$D/logs-$CASE/lane.status"
  common_asserts "failed:$TASK" -
fi

hold_probe_lock() { # another LIVE process (this shell) is probing the only candidate
  L="$D/verdicts/probing-opencode-fake_model-1"; mkdir -p "$L"; echo $$ > "$L/pid"; date +%s > "$L/ts"
}
echo "K7: pid-only TERM while waiting on another lane's probe"
setup K7; hold_probe_lock; launch
wait_for 'STARTUP'; sleep 4
check "still waiting on the probe (no START)" [ -z "$(grep ' START B1' "$D/logs-$CASE/lane.status")" ]
FAKE_MODE=pass signal_and_wait TERM pid 143   # no build ran, so no CLI pids to check
check "REPORT created, ends 'VERDICT: FAIL cancelled'" last_line_is "$REPORT" "VERDICT: FAIL cancelled"
check "REPORT lists (none)" section_has "(none)"
common_asserts "failed:$TASK:B1" B1

echo "K8: the shared probe verdict is still reused after the wait"
setup K8; hold_probe_lock; FAKE_MODE=hang; launch
wait_for 'STARTUP'; sleep 3
printf '{"state":"alive","until":%s,"checked":0,"reset":null,"writer":"t","evidence":""}\n' $(( $(date +%s) + 600 )) > "$D/verdicts/opencode-fake_model-1.json"
wait_for 'START B1' "$D/cli.pids" && signal_and_wait TERM group 143

[ "$FAILS" = 0 ] && { echo "ALL TESTS PASSED"; exit 0; }
echo "$FAILS CHECK(S) FAILED"; exit 1
