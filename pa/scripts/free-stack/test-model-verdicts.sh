#!/usr/bin/env bash
TD=$(mktemp -d 2>/dev/null || echo /tmp/mvtest-$$)
export PA_MODEL_VERDICT_DIR="$TD/verdicts"
mkdir -p "$PA_MODEL_VERDICT_DIR"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="$(cygpath -m "$REPO" 2>/dev/null || printf '%s' "$REPO")"
# SCRATCH PA_HOME (deep-recheck 2026-10-30): verdict_write_dead calls `pa model-cap --penalize` and the
# case-12 lane takes slots, claims, hop rows and --success — without this every run wrote learned rows
# (c-m1..c-e, kilo-*) into the operator's real ~/.pa/model-concurrency.json. A Windows-form path, not
# /tmp: `pa` is a native node process and must resolve the same directory bash writes.
export PA_HOME="$REPO/scratch/mv-home-$$-$(date +%s)"
mkdir -p "$PA_HOME"
. "$REPO/pa/scripts/free-stack/model-verdicts.sh"

fail() { echo "FAIL: $1"; exit 1; }

lf="$TD/r1.log"; echo "rate limit exceeded" > "$lf"; k1=$(verdict_key c m1); verdict_write_dead "$k1" "$lf" "t1"; r=$(verdict_read "$k1"); echo "$r" | grep -q '^dead ' || fail 1

lf2="$TD/r2.log"; echo "too many requests" > "$lf2"; k2=$(verdict_key c m2); verdict_write_dead "$k2" "$lf2" "t2"; now=$(date +%s); untilv=$(grep -o '"until":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k2.json" | cut -d: -f2); [ $((untilv - now)) -ge 1795 ] && [ $((untilv - now)) -le 1805 ] || fail 2

lf3="$TD/r3.log"; echo "rate limit will reset in 3 hours" > "$lf3"; k3=$(verdict_key c m3); verdict_write_dead "$k3" "$lf3" "t3"; resetv=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k3.json" | cut -d: -f2); [ "$resetv" = "7200" ] || fail 3

k4=$(verdict_key c m4); printf '{"state":"dead","until":%s,"checked":%s,"reset":600,"writer":"x","evidence":""}\n' $(( $(date +%s)-1 )) $(date +%s) > "$PA_MODEL_VERDICT_DIR/$k4.json"; verdict_dead_fresh "$k4" && fail 4 || true

k5=$(verdict_key c m5); echo "garbage" > "$PA_MODEL_VERDICT_DIR/$k5.json"; verdict_read "$k5"; rc=$?; [ $rc -ne 0 ] || fail 5

k6=$(verdict_key c m6); probe_lock_acquire "$k6" || fail 6a; (export PA_MODEL_VERDICT_DIR="$PA_MODEL_VERDICT_DIR"; . "$REPO/pa/scripts/free-stack/model-verdicts.sh"; probe_lock_acquire "$k6" && exit 99) && fail 6b || true

k7=$(verdict_key c m7); mkdir -p "$PA_MODEL_VERDICT_DIR/probing-$k7"; echo 499999999 > "$PA_MODEL_VERDICT_DIR/probing-$k7/pid"; echo $(($(date +%s)-1000)) > "$PA_MODEL_VERDICT_DIR/probing-$k7/ts"; probe_lock_wait_reuse "$k7" 0; rc=$?; [ $rc -eq 2 ] || fail 7

k8=$(verdict_key c m8); probe_lock_acquire "$k8"; probe_lock_wait_reuse "$k8" 9999999999; rc=$?; [ $rc -eq 2 ] || fail 8; probe_lock_release "$k8"

k9=$(verdict_key c m9); rm -f "$PA_MODEL_VERDICT_DIR"/*.json; lf9a="$TD/r9a.log"; echo "reset in 12 minutes" > "$lf9a"; verdict_write_dead "$(verdict_key c a)" "$lf9a" "x"; lf9b="$TD/r9b.log"; echo "reset in 4 minutes" > "$lf9b"; verdict_write_dead "$(verdict_key c b)" "$lf9b" "x"; lf9c="$TD/r9c.log"; echo "retry after 100 seconds" > "$lf9c"; verdict_write_dead "$(verdict_key c c)" "$lf9c" "x"; lf9d="$TD/r9d.log"; echo "too many" > "$lf9d"; verdict_write_dead "$(verdict_key c d)" "$lf9d" "x"; br=$(verdict_bestreset); [ "$br" = "100" ] || fail 9a; rm -f "$PA_MODEL_VERDICT_DIR"/*.json; lf9e="$TD/r9e.log"; echo "reset in 12 minutes" > "$lf9e"; verdict_write_dead "$(verdict_key c e)" "$lf9e" "x"; br2=$(verdict_bestreset); [ -z "$br2" ] || fail 9b

k10=$(verdict_key c m10); verdict_write_alive "$k10" "x"; verdict_alive_fresh "$k10" || fail 10a; now10=$(date +%s); printf '{"state":"alive","until":%s,"checked":%s,"reset":null,"writer":"x","evidence":""}\n' $((now10-601)) $((now10-601)) > "$PA_MODEL_VERDICT_DIR/$k10.json"; verdict_alive_fresh "$k10" && fail 10b || true

if command -v pa >/dev/null 2>&1; then
  # case 13 (deep-recheck 2026-10-30): verdict_write_dead's governor drop lands on the CALLER'S claimed
  # tag ($4 — the lane's per-CLI pool for kg*/dclaude), never on the per-model verdict key.
  lf13="$TD/r13.log"; echo "Rate limit exceeded" > "$lf13"; k13=$(verdict_key kgzclaude glm-x)
  verdict_write_dead "$k13" "$lf13" "t13" "kgzclaude-default"
  c13a=$(pa model-cap --cap kgzclaude-default 2>/dev/null); [ "$c13a" = 1 ] || fail "13a: claimed pool kgzclaude-default cap '$c13a' (want 1: 3 halves)"
  pa model-cap --list 2>/dev/null | grep -q "\"$k13\"" && fail "13b: the verdict key $k13 learned a row nobody claims"
  # no 4th arg => NO governor write at all (pass 2 semantics): a dead-verdict write without a
  # claimed tag must not learn into the per-model verdict key either — a plain probe failure is
  # not concurrency evidence, and the key is a tag no run claims (deep-recheck 2026-10-30 pass 2;
  # pass 1's ${4:-$key} default-to-key penalize removed).
  verdict_write_dead "$(verdict_key kilo m13)" "$lf13" "t13"; c13c=$(pa model-cap --cap kilo-m13 2>/dev/null); [ "$c13c" = 3 ] || fail "13c: no-arg write must not penalize (cap '$c13c', want default 3)"
  pa model-cap --list 2>/dev/null | grep -q '"kilo-m13"' && fail "13c2: no-arg write learned a kilo-m13 row nobody claims"
  # isolation: every penalize above landed in THIS scratch PA_HOME (the claimed-tag drop from 13a —
  # the c-m1 row the old default-to-key penalize created no longer exists under pass-2 semantics)
  [ -f "$PA_HOME/model-concurrency.json" ] && grep -q '"kgzclaude-default"' "$PA_HOME/model-concurrency.json" || fail "13d: penalize writes did not land in the scratch PA_HOME"
  echo "case 13: ok (penalize on the claimed tag; scratch PA_HOME)"
fi

# case 14-18 (2026-11-03, vi-e274201137fb): account-level quota texts + compact reset parser.
# 14: OpenCode free-usage text is CAPTURED as evidence (was missed entirely) with no advertised reset => quota-class 14400 bench (QD1 2026-11-11).
lf14="$TD/r14.log"; echo "Free usage limit reached" > "$lf14"; k14=$(verdict_key c m14); verdict_write_dead "$k14" "$lf14" "t14"
grep -q '"evidence":"Free usage limit reached"' "$PA_MODEL_VERDICT_DIR/$k14.json" || fail "14a: quota evidence not captured"
r14=$(grep -o '"reset":[^,]*' "$PA_MODEL_VERDICT_DIR/$k14.json" | cut -d: -f2); [ "$r14" = "null" ] || fail "14b: no-reset log must keep reset null (got $r14)"
now14=$(date +%s); u14=$(grep -o '"until":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k14.json" | cut -d: -f2); [ $((u14 - now14)) -ge 14395 ] && [ $((u14 - now14)) -le 14405 ] || fail "14c: quota class 4h bench expected"
# 15: AGY account quota, compact hours — 'Resets in 89h' parses (uncapped 320400) and is capped at 7200 by the caller.
lf15="$TD/r15.log"; echo "Individual quota reached. Resets in 89h" > "$lf15"; k15=$(verdict_key c m15); verdict_write_dead "$k15" "$lf15" "t15"
r15=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k15.json" | cut -d: -f2); [ "$r15" = "7200" ] || fail "15: Resets-in-89h must cap to 7200 (got $r15)"
# 16: combined compact 'Resets in 1h 23m' => 1*3600 + 23*60 = 4980 (minutes must not be dropped).
lf16="$TD/r16.log"; echo "quota reached, Resets in 1h 23m" > "$lf16"; k16=$(verdict_key c m16); verdict_write_dead "$k16" "$lf16" "t16"
r16=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k16.json" | cut -d: -f2); [ "$r16" = "4980" ] || fail "16: Resets-in-1h-23m must be 4980 (got $r16)"
# 17: compact minutes 'resets in 45m' => 2700.
lf17="$TD/r17.log"; echo "Individual quota reached, resets in 45m" > "$lf17"; k17=$(verdict_key c m17); verdict_write_dead "$k17" "$lf17" "t17"
r17=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k17.json" | cut -d: -f2); [ "$r17" = "2700" ] || fail "17: resets-in-45m must be 2700 (got $r17)"
# 18: negative control — a bare '45m' with NO reset keyword must NOT parse as a reset.
lf18="$TD/r18.log"; echo "finished the sweep in 45m, all good" > "$lf18"; k18=$(verdict_key c m18); verdict_write_dead "$k18" "$lf18" "t18"
r18=$(grep -o '"reset":[^,]*' "$PA_MODEL_VERDICT_DIR/$k18.json" | cut -d: -f2); [ "$r18" = "null" ] || fail "18: bare 45m without reset keyword must stay null (got $r18)"

# case 19-22 (2026-11-03 verifier follow-up, tt-e7cbe8d2ffc4): leading-zero octal, no-space
# combined reset, quota-line shadowing a later reset line, reversed quota text in ratelimited().
# 19 (F1): 'Resets in 09h' — leading zero must not hit bash octal (pre-fix: arithmetic error, null reset, 30-min bench).
lf19="$TD/r19.log"; echo "Individual quota reached. Resets in 09h" > "$lf19"; k19=$(verdict_key c m19); verdict_write_dead "$k19" "$lf19" "t19"
r19=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k19.json" | cut -d: -f2); [ "$r19" = "7200" ] || fail "19: Resets-in-09h must parse 9h and cap to 7200 (got $r19)"
# 20 (F4): combined compact WITHOUT the inner space — 'Resets in 1h23m' => 4980 (minutes must not be dropped).
lf20="$TD/r20.log"; echo "Individual quota reached. Resets in 1h23m" > "$lf20"; k20=$(verdict_key c m20); verdict_write_dead "$k20" "$lf20" "t20"
r20=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k20.json" | cut -d: -f2); [ "$r20" = "4980" ] || fail "20: Resets-in-1h23m must be 4980 (got $r20)"
# 21 (F2): a quota-only line BEFORE a reset-bearing line must not shadow it — reset parses from the later line.
lf21="$TD/r21.log"; printf 'Free usage limit reached\nIndividual quota reached. Resets in 89h\n' > "$lf21"; k21=$(verdict_key c m21); verdict_write_dead "$k21" "$lf21" "t21"
r21=$(grep -o '"reset":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k21.json" | cut -d: -f2); [ "$r21" = "7200" ] || fail "21: later Resets-in-89h line must not be shadowed by the quota-only line (got $r21)"
# 22 (F3): reversed phrasing 'You exceeded your quota' must classify as rate-limited by ratelimited().
eval "$(grep -m1 '^ratelimited()' "$REPO/pa/scripts/free-stack/lane.sh")"
lf22="$TD/r22.log"; printf 'You exceeded your quota. Please retry later.\n' > "$lf22"
ratelimited "$lf22" || fail "22: reversed 'exceeded your quota' must classify as rate-limited"

# case 23-24 (2026-11-11, FP1): exact-match probe + dead-evidence fallback.
# 23a (probe false-alive): a log containing ONLY the echoed argv+prompt (kilo pooled models echo
# their own argv incl. the literal prompt text) must FAIL the exact-match check (-aqx).
printf 'Running: mycli --model x --prompt "Reply with exactly: PROBE_OK"\nReply with exactly: PROBE_OK\n' > "$TD/probe-echo.log"
grep -aqx PROBE_OK "$TD/probe-echo.log" && fail "23a: echoed-prompt-only probe log must not pass the exact-match check" || true
# 23b (positive control): a log whose own line is exactly PROBE_OK must PASS.
printf 'PROBE_OK\n' > "$TD/probe-ok.log"; grep -aqx PROBE_OK "$TD/probe-ok.log" || fail "23b: exact PROBE_OK line must pass the exact-match check"
# 23c (regression guard): both lane scripts use the exact-match form; the loose form is gone.
grep -q 'grep -aqx PROBE_OK' "$REPO/pa/scripts/free-stack/lane.sh" || fail "23c: lane.sh lost the exact-match probe check"
grep -q 'grep -aqx PROBE_OK' "$REPO/pa/scripts/free-stack/lane-v2.sh" || fail "23c: lane-v2.sh lost the exact-match probe check"
! grep -q 'grep -aq PROBE_OK' "$REPO/pa/scripts/free-stack/lane.sh" || fail "23c: loose grep -aq PROBE_OK still present in lane.sh"
! grep -q 'grep -aq PROBE_OK' "$REPO/pa/scripts/free-stack/lane-v2.sh" || fail "23c: loose grep -aq PROBE_OK still present in lane-v2.sh"
echo "case 23: ok (exact-match probe; echoed argv fails, exact line passes, both lanes patched)"
# 24 (dead evidence fallback): a log with NO rate-limit keyword lines must still yield NON-empty
# evidence (last non-empty line) with reset staying null.
lf24="$TD/r24.log"; printf 'kgclaude: the session has posted no events yet - it may still be queued\n' > "$lf24"
k24=$(verdict_key c m24); verdict_write_dead "$k24" "$lf24" "t24"
ev24=$(grep -o '"evidence":"[^"]*"' "$PA_MODEL_VERDICT_DIR/$k24.json")
[ "$ev24" = '"evidence":""' ] && fail "24a: keyword-less log must fall back to the last non-empty line (evidence empty)"
r24=$(grep -o '"reset":[^,]*' "$PA_MODEL_VERDICT_DIR/$k24.json" | cut -d: -f2); [ "$r24" = "null" ] || fail "24b: keyword-less log must keep reset null (got $r24)"
echo "case 24: ok (dead-evidence fallback to last non-empty line)"

# case 25-26 (2026-11-11, QD1): split dead-window by error class + no-output strikes.
# 25a: kilo hard-quota text (no time) => 4h bench, reset null.
lf25a="$TD/r25a.log"; echo "Too Many Requests: Free model usage limit reached. Please try again later, or switch to a paid model or your own API key." > "$lf25a"
k25a=$(verdict_key c m25a); verdict_write_dead "$k25a" "$lf25a" "t25"; now25=$(date +%s)
u25a=$(grep -o '"until":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k25a.json" | cut -d: -f2); [ $((u25a - now25)) -ge 14395 ] && [ $((u25a - now25)) -le 14405 ] || fail "25a: kilo quota text must bench 4h (14400)"
r25a=$(grep -o '"reset":[^,]*' "$PA_MODEL_VERDICT_DIR/$k25a.json" | cut -d: -f2); [ "$r25a" = "null" ] || fail "25a2: quota-without-time must keep reset null (got $r25a)"
# 25b: temporary upstream limit text (no time, no quota words) => still the 30-min default.
lf25b="$TD/r25b.log"; echo "temporarily rate-limited upstream. Please retry shortly, or add your own key" > "$lf25b"
k25b=$(verdict_key c m25b); verdict_write_dead "$k25b" "$lf25b" "t25"; now25b=$(date +%s)
u25b=$(grep -o '"until":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k25b.json" | cut -d: -f2); [ $((u25b - now25b)) -ge 1795 ] && [ $((u25b - now25b)) -le 1805 ] || fail "25b: temporary rate-limit must keep the 1800 default (got $((u25b - now25b)))"
# 25c: quota text WITH an advertised reset — the advertised value wins over the class default.
lf25c="$TD/r25c.log"; echo "Free usage limit reached. Resets in 30 minutes" > "$lf25c"
k25c=$(verdict_key c m25c); verdict_write_dead "$k25c" "$lf25c" "t25"; now25c=$(date +%s)
u25c=$(grep -o '"until":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k25c.json" | cut -d: -f2); [ $((u25c - now25c)) -ge 1795 ] && [ $((u25c - now25c)) -le 1805 ] || fail "25c: advertised 30-min reset must win over the 4h class default (got $((u25c - now25c)))"
echo "case 25: ok (quota 4h; temporary 30min; advertised wins)"
# 26a/26b/26c: no-output strikes — 2 strikes no demotion, 3rd strike dead 4h, clear works.
k26=$(verdict_key c m26); lf26="$TD/r26.log"; echo "DONE" > "$lf26"
nooutput_strike "$k26" "$lf26" && fail "26a1: first strike must not demote"
nooutput_strike "$k26" "$lf26" && fail "26a2: second strike must not demote"
verdict_dead_fresh "$k26" >/dev/null 2>&1 && fail "26a3: no dead verdict before 3 strikes"
[ "$(cat "$PA_MODEL_VERDICT_DIR/strikes-$k26" 2>/dev/null)" = "2" ] || fail "26a4: strike counter must read 2"
nooutput_strike "$k26" "$lf26" || fail "26b1: third strike must demote"
verdict_dead_fresh "$k26" >/dev/null 2>&1 || fail "26b2: dead verdict missing after 3 strikes"
ev26=$(grep -o '"writer":"[^"]*"' "$PA_MODEL_VERDICT_DIR/$k26.json"); [ "$ev26" = '"writer":"nooutput-strikes"' ] || fail "26b3: writer must be nooutput-strikes (got $ev26)"
until26=$(date +%s); u26=$(grep -o '"until":[0-9]*' "$PA_MODEL_VERDICT_DIR/$k26.json" | cut -d: -f2); [ $((u26 - until26)) -ge 14395 ] && [ $((u26 - until26)) -le 14405 ] || fail "26b4: strike demotion must bench 4h"
[ -f "$PA_MODEL_VERDICT_DIR/strikes-$k26" ] && fail "26b5: strike file must be cleared on demotion"
k26x=$(verdict_key c m26x); nooutput_strike "$k26x" "$lf26" >/dev/null 2>&1; nooutput_clear "$k26x"; [ -f "$PA_MODEL_VERDICT_DIR/strikes-$k26x" ] && fail "26c: nooutput_clear must remove the strike file"
# 26d: both lane runners wired — strikes in the INCOMPLETE branch, clear in the END branch, v2 sources model-verdicts.sh.
grep -q 'nooutput_strike "$tag" "$log"' "$REPO/pa/scripts/free-stack/lane.sh" || fail "26d1: lane.sh lost the nooutput_strike call"
grep -q 'nooutput_strike "$tag" "$log"' "$REPO/pa/scripts/free-stack/lane-v2.sh" || fail "26d2: lane-v2.sh lost the nooutput_strike call"
grep -q 'nooutput_clear "$tag"' "$REPO/pa/scripts/free-stack/lane.sh" || fail "26d3: lane.sh lost the nooutput_clear call"
grep -q 'nooutput_clear "$tag"' "$REPO/pa/scripts/free-stack/lane-v2.sh" || fail "26d4: lane-v2.sh lost the nooutput_clear call"
grep -q 'model-verdicts.sh' "$REPO/pa/scripts/free-stack/lane-v2.sh" || fail "26d5: lane-v2.sh must source model-verdicts.sh"
echo "case 26: ok (no-output strikes: 3 strikes => dead 4h; success clears)"

k11=$(verdict_key c m11); echo x > "$PA_MODEL_VERDICT_DIR/old.json"; touch -d "25 hours ago" "$PA_MODEL_VERDICT_DIR/old.json" 2>/dev/null || true; echo y > "$PA_MODEL_VERDICT_DIR/new.json"; verdict_prune; [ -f "$PA_MODEL_VERDICT_DIR/old.json" ] && fail 11a || true; [ -f "$PA_MODEL_VERDICT_DIR/new.json" ] || fail 11b

# case 12: REAL double-lane E2E through the patched lane.sh. Isolated briefs/log dirs;
# verdicts stay in this test's PA_MODEL_VERDICT_DIR (the lane child inherits it).
# Direction A (candidate alive): run 1 probes + ENDs; run 2 runs NO probe (alive verdict reused) + ENDs.
# Direction B (candidate dead): run 1 probe fails + writes a dead verdict; run 2 skips via the
# shared-verdict line without probing. Either direction proves the cache; record which fired.
LANE="$REPO/pa/scripts/free-stack/lane.sh"
if ! grep -q verdict_write_dead "$LANE" 2>/dev/null; then
  echo "E2E: SKIP (lane not yet patched)"
else
  # Windows-visible path (NOT Git Bash /tmp): the worker CLIs resolve /tmp/... as D:\tmp\...
  # and cannot read briefs there. Left in place on failure for inspection; removed on success.
  E2ED="$REPO/scratch/mv-e2e-$$-$(date +%s)"
  mkdir -p "$E2ED/briefs" "$E2ED/logs1" "$E2ED/logs2"
  printf 'Write the single line DONE to %s/REPORT-zz-mv-e2e.md, then end your reply with a final line reading exactly: VERDICT: PASS\n' "$E2ED/briefs" > "$E2ED/briefs/zz-mv-e2e.md"
  printf 'zz-mv-e2e\n' > "$E2ED/queue.txt"
  # Pin the chain via LANE_CHAINS (chains.sh is re-sourced before every brief and clobbers
  # BUILDERS/VERIFIERS unconditionally; URB_BUILDERS is only the startup default). Keep the
  # single-line quoted assignment shape chains.sh documents.
  printf 'BUILDERS="kilo:kilo/liquid/lfm-2.5-2.6b:free"\nVERIFIERS="kilo:kilo/liquid/lfm-2.5-2.6b:free"\n' > "$E2ED/chains.sh"
  run_e2e_lane() { BRIEFS_DIR="$E2ED/briefs" LANE_LOG_DIR="$E2ED/$1" LANE_CHAINS="$E2ED/chains.sh" \
    bash "$LANE" "$E2ED/queue.txt" >/dev/null 2>&1; }
  run_e2e_lane logs1
  r1="$E2ED/logs1/lane.status"
  if grep -qa "START zz-mv-e2e" "$r1" 2>/dev/null; then
    # Direction A: alive. Run 2 must not write a probe file and must END again.
    run_e2e_lane logs2
    r2="$E2ED/logs2/lane.status"
    ls "$E2ED/logs2"/probe-zz-mv-e2e-* >/dev/null 2>&1 && fail "E2E-A: run 2 wrote a probe file; alive verdict was not reused"
    grep -qaE "END +zz-mv-e2e" "$r2" 2>/dev/null || fail "E2E-A: run 2 did not END"
    echo "E2E: PASS (direction A: probe then alive-reuse)"
  else
    grep -qa "probe failed/rate-limited" "$r1" 2>/dev/null || fail "E2E-B: run 1 neither started nor probe-failed — inspect $r1"
    k=$(verdict_key kilo kilo_liquid_lfm-2.5-2.6b_free)
    verdict_dead_fresh "$k" >/dev/null 2>&1 || fail "E2E-B: dead verdict missing after probe failure"
    run_e2e_lane logs2
    grep -qa "shared verdict" "$E2ED/logs2/lane.status" 2>/dev/null || fail "E2E-B: run 2 did not reuse the shared verdict"
    echo "E2E: PASS (direction B: dead verdict then shared-verdict skip)"
  fi
fi
rm -rf "$E2ED" 2>/dev/null || true
rm -rf "$PA_HOME" 2>/dev/null || true

echo "ALL TESTS PASSED"
exit 0
