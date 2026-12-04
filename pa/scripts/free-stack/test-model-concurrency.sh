#!/usr/bin/env bash
# Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
# WP-D (cli-fleet) harness: governor slots (`pa model-cap`) + lane wiring (`pa hop`, advisory claims).
# Everything runs under a SCRATCH PA_HOME — never the real ~/.pa. Exit non-zero on any failure; prints `# pass N`.
# Usage (repo root): bash pa/scripts/free-stack/test-model-concurrency.sh
_REPO_DERIVED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="${REPO:-$(cygpath -m "$_REPO_DERIVED" 2>/dev/null || printf '%s' "$_REPO_DERIVED")}"
SCR="$REPO/scratch/mc-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/briefs" "$SCR/logs"
export PA_HOME="$SCR/home"
export PA_MODEL_VERDICT_DIR="$SCR/verdicts"; mkdir -p "$PA_MODEL_VERDICT_DIR"
export PA_MODEL_CAP_WAIT_MS=300
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH
SLOTS="$PA_HOME/model-concurrency-slots"
PASS=0
fail() { echo "FAIL: $1"; echo "(scratch left at $SCR)"; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $1"; }
# slot dir spelling comparable across MSYS/Windows path forms
norm() { printf '%s' "$1" | tr 'A-Z\\' 'a-z/' | sed -E 's#^/([a-z])/#\1:/#'; }

# --- case 1: cap 1 => first --take exits 0, second exits 1 ------------------------------------
pa model-cap --set t1 1 >/dev/null 2>&1 || fail "1: --set t1 1"
d1=$(pa model-cap --take t1 2>/dev/null); rc=$?; [ $rc -eq 0 ] || fail "1a: first --take rc=$rc"
pa model-cap --take t1 >/dev/null 2>&1; rc=$?; [ $rc -eq 1 ] || fail "1b: second --take rc=$rc (want 1)"
pa model-cap --release "$d1" >/dev/null 2>&1
pa model-cap --take t1 >/dev/null 2>&1 || fail "1c: --take after release should succeed"
rm -rf "$SLOTS"/t1.* 2>/dev/null
ok "cap 1: first take 0, second take 1, release frees the slot"

# --- case 2: bash-created slot (lane spelling) is seen by `pa model-cap --take` ---------------
pa model-cap --set t2 1 >/dev/null 2>&1
mkdir -p "$SLOTS/t2.1" && echo $$ > "$SLOTS/t2.1/pid" && date +%s > "$SLOTS/t2.1/ts" && echo "bash-witness" > "$SLOTS/t2.1/writer"
pa model-cap --take t2 >/dev/null 2>&1; rc=$?; [ $rc -eq 1 ] || fail "2a: TS take ignored the bash-created flat slot t2.1 (rc=$rc)"
rm -rf "$SLOTS/t2.1"
d2=$(pa model-cap --take t2 2>/dev/null) || fail "2b: take after bash slot removed"
[ "$(norm "$d2")" = "$(norm "$SLOTS/t2.1")" ] || fail "2c: TS slot spelling '$d2' != flat <tag>.<k> '$SLOTS/t2.1'"
[ -f "$d2/pid" ] && [ -f "$d2/ts" ] && [ -f "$d2/writer" ] || fail "2d: TS slot lacks pid/ts/writer files"
rm -rf "$SLOTS"/t2.* 2>/dev/null
ok "cross-language slot spelling: bash slot blocks TS take; TS slot is flat <tag>.<k> with pid/ts/writer"

# --- case 4 (before 3): --penalize halves a learned cap ---------------------------------------
( export PA_MODEL_CAP_DEFAULT=6
  pa model-cap --penalize t4 >/dev/null 2>&1; c1=$(pa model-cap --cap t4 2>/dev/null)
  [ "$c1" = 3 ] || { echo "FAIL: 4a: penalize 6 -> '$c1' (want 3)"; exit 1; }
  pa model-cap --penalize t4 >/dev/null 2>&1; c2=$(pa model-cap --cap t4 2>/dev/null)
  [ "$c2" = 1 ] || { echo "FAIL: 4b: penalize 3 -> '$c2' (want 1)"; exit 1; } ) || fail "4: penalize halving"
ok "--penalize halves a learned cap (6 -> 3 -> 1)"

# --- fake kgzclaude (resolved via PATH by `cmd //c kgzclaude`) so the lane never touches a real model ---
cat > "$SCR/fakebin/kgzclaude.cmd" <<'EOF'
@echo off
echo PROBE_OK
ping -n 7 127.0.0.1 >nul
call git status --short >nul 2>&1
call git stash list 1>>"%FAKE_STASH_OUT%" 2>&1
echo VERDICT: PASS
EOF
printf 'noop wp-d brief\nFILES: scratch/mc-test-claimed-file.txt\n' > "$SCR/briefs/zz-wpd-noop.md"
printf 'BUILDERS="kgzclaude:x"\nVERIFIERS="kgzclaude:x"\n' > "$SCR/chains.sh"
printf 'zz-wpd-noop\n' > "$SCR/queue.txt"
export FAKE_STASH_OUT="$SCR/stash-out.txt"
FAKEBIN=$(cd "$SCR/fakebin" && pwd)   # MSYS form: a "D:/" prefix would be split at the colon inside PATH
run_lane() { # $1 = logs dir name, $2 = PATH to use
  ( export PATH="$2"; BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/$1" LANE_CHAINS="$SCR/chains.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 ); }

# --- case 5: lane + pa hop + advisory claim over a fake worker --------------------------------
run_lane logs5 "$FAKEBIN:$PATH" &
LPID=$!
seen=0; for i in $(seq 1 60); do
  if grep -q "mc-test-claimed-file" "$PA_HOME/reservations.json" 2>/dev/null; then seen=1; break; fi; sleep 1; done
[ $seen = 1 ] || { kill $LPID 2>/dev/null; fail "5a: no reservation row for the brief's FILES path during the run"; }
wait $LPID
st="$SCR/logs5/lane.status"
grep -qaE "END +zz-wpd-noop" "$st" || fail "5b: lane did not END (see $st)"
if grep -q "mc-test-claimed-file" "$PA_HOME/reservations.json" 2>/dev/null; then
  # a released row may linger as a tombstone; require the active claims view to be empty of it
  pa claims 2>/dev/null | grep -q "mc-test-claimed-file" && fail "5c: reservation still active after the brief ended"
fi
grep -qa '"from":"lane"' "$PA_HOME/logs/cli-hops.jsonl" 2>/dev/null || fail "5d: no pa hop ledger row from the lane"
grep -qa '"guard":"git-stash"' "$PA_HOME/logs/cli-hops.jsonl" 2>/dev/null || fail "5e: hop row does not echo guard git-stash"
grep -qa "git stash refused: shared-tree guard" "$FAKE_STASH_OUT" 2>/dev/null || fail "5f: git stash inside the wrapped run was not refused (see $FAKE_STASH_OUT)"
[ -z "$(ls "$SLOTS"/kgzclaude-default.* 2>/dev/null)" ] || fail "5g: model slot not released after the run"
ok "lane run: reservation row during run, gone after; hop row (guard git-stash); stash refused inside the wrapped run; slot released"

# --- case 5h/5i: pa hop guard direct ----------------------------------------------------------
out=$(pa hop --from test --guard git-stash -- git stash list 2>&1); rc=$?
[ $rc -ne 0 ] && printf '%s' "$out" | grep -q "git stash refused" || fail "5h: hop did not refuse git stash (rc=$rc out=$out)"
pa hop --from test --guard git-stash -- git status --short >/dev/null 2>&1 || fail "5i: hop did not pass git status through"
ok "pa hop --guard git-stash refuses stash, passes git status"

# --- case 3: pa removed from PATH => direct-invoke fallback, default cap, claims fail open ----
NOPA=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v 'npm-global' | paste -sd: -)
PATH="$NOPA" command -v pa >/dev/null 2>&1 && fail "3a: could not remove pa from PATH"
rm -rf "$SCR/logs3"
run_lane logs3 "$FAKEBIN:$NOPA"
st3="$SCR/logs3/lane.status"
grep -qaE "END +zz-wpd-noop" "$st3" || fail "3b: lane without pa did not END (see $st3)"
grep -qa "NOTE pa not on PATH" "$st3" || fail "3c: no fallback STATUS note"
grep -qa "CLAIM zz-wpd-noop" "$st3" || fail "3d: no fail-open CLAIM line"
ok "pa absent: direct-invoke fallback, one NOTE, CLAIM fail-open line, lane still ENDs"

# --- case 6 (deep-recheck 2026-10-30): a rate-limited kg run (probe, or the main run when case 5 left an alive verdict) drops the CLAIMED per-CLI pool ----
# lane.sh claims kgzclaude-default (and lane-v2.sh kgqclaude-default); the drop must land there,
# never on the per-model verdict key (kgzclaude-x), or the admitted cap never shrinks.
mkdir -p "$SCR/fakebin6"
for c in kgzclaude kgqclaude; do printf '@echo off\r\necho PROBE_OK\r\necho Rate limit exceeded\r\n' > "$SCR/fakebin6/$c.cmd"; done
FAKEBIN6=$(cd "$SCR/fakebin6" && pwd)
pa model-cap --cap kgzclaude-default 2>/dev/null | grep -qx 3 || fail "6pre: kgzclaude-default should start at the default 3"
rm -rf "$SCR/logs6"
( export PATH="$FAKEBIN6:$PATH"; BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs6" LANE_CHAINS="$SCR/chains.sh" \
  LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qaE "probe failed/rate-limited|RATELIMIT zz-wpd-noop" "$SCR/logs6/lane.status" || fail "6a: lane did not see the rate limit (see $SCR/logs6/lane.status)"
c6=$(pa model-cap --cap kgzclaude-default 2>/dev/null); [ "$c6" = 1 ] || fail "6b: lane.sh claimed pool kgzclaude-default cap '$c6' after a rate limit (want 1)"
pa model-cap --list 2>/dev/null | grep -q '"kgzclaude-x"' && fail "6c: lane.sh learned into kgzclaude-x, a tag no run claims"
printf 'BUILDERS="kgqclaude:x"\nVERIFIERS="kgqclaude:x"\n' > "$SCR/chains6.sh"
rm -rf "$SCR/logs6b"
( export PATH="$FAKEBIN6:$PATH"; BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs6b" LANE_CHAINS="$SCR/chains6.sh" \
  LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/lane-v2.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qaE "probe failed/rate-limited|RATELIMIT zz-wpd-noop" "$SCR/logs6b/lane.status" || fail "6d: lane-v2 did not see the rate limit (see $SCR/logs6b/lane.status)"
c6b=$(pa model-cap --cap kgqclaude-default 2>/dev/null); [ "$c6b" = 1 ] || fail "6e: lane-v2.sh claimed pool kgqclaude-default cap '$c6b' after a rate limit (want 1)"
ok "rate-limited kg probe drops the claimed per-CLI pool (lane.sh + lane-v2.sh), never the per-model key"

# --- case 7 (deep-recheck 2026-10-30 pass 2): the ratelimited() regex twins all match the hyphenated
# "temporarily rate-limited upstream" phrasing (OpenRouter). A miss logs INCOMPLETE instead of
# RATELIMIT and the run sheds no capacity (the 2026-10-30 case-12 E2E environmental failure).
rx_of() { # the regex INSIDE the ratelimited() definition only — an unanchored first
  # grep -qE in the file would silently test the wrong expression if one is added above it
  awk '/^ratelimited\(\)/{f=1} f && /grep -qE/ { if (match($0, /grep -qE "[^"]+"/)) { print substr($0, RSTART+11, RLENGTH-12); exit } } f && /^\}/{f=0}' "$1"; }
for f in "pa/scripts/free-stack/lane.sh" "pa/scripts/free-stack/lane-v2.sh" "pa/scripts/doctor/doctor.sh"; do
  rx=$(rx_of "$REPO/$f"); [ -n "$rx" ] || fail "7pre: no ratelimited regex found in $f"
  printf '%s\n' "[Liquid] liquid/lfm-2.5-2.6b:free is temporarily rate-limited upstream" | grep -qE "$rx" || fail "7: ratelimited() in $f misses the hyphenated 'rate-limited' phrasing"
done
ok "ratelimited() regex twins (lane.sh, lane-v2.sh, doctor.sh) match 'temporarily rate-limited upstream'"
rx_l=$(rx_of "$REPO/pa/scripts/free-stack/lane.sh"); rx_v=$(rx_of "$REPO/pa/scripts/free-stack/lane-v2.sh"); rx_d=$(rx_of "$REPO/pa/scripts/doctor/doctor.sh")
[ "$rx_l" = "$rx_v" ] && [ "$rx_l" = "$rx_d" ] || fail "7b: ratelimited() regex twins diverge — lane.sh, lane-v2.sh and doctor.sh must carry the same pattern"
printf '%s\n' "Free usage limit reached" | grep -qE "$rx_l" || fail "7c: ratelimited() misses the OpenCode 'Free usage limit reached' text"
printf '%s\n' "Individual quota reached. Resets in 89h" | grep -qE "$rx_l" || fail "7d: ratelimited() misses the AGY 'Individual quota reached' text"
printf '%s\n' "You exceeded your quota. Please retry later." | grep -qE "$rx_l" || fail "7e: ratelimited() misses the reversed 'exceeded your quota' text"
ok "ratelimited() twins byte-identical across lane.sh/lane-v2.sh/doctor.sh and match account-quota texts (2026-11-03)"

# --- case 8 (deep-recheck 2026-10-30 pass 2): a plain probe failure (no rate-limit evidence) must
# NOT shed governor capacity — verdict_write_dead penalizes only when the caller passes the claimed
# tag, and lane.sh passes it only on ratelimited evidence (parity with lane-v2.sh). Fresh PA_HOME
# subshell so case 6's kgzclaude-default drop cannot mask the assert.
mkdir -p "$SCR/fakebin8"
printf '@echo off\r\necho hello, not the probe reply\r\n' > "$SCR/fakebin8/kgzclaude.cmd"
FAKEBIN8=$(cd "$SCR/fakebin8" && pwd)
rm -rf "$SCR/logs8"
(
  export PA_HOME="$SCR/home8"; mkdir -p "$PA_HOME"
  export PA_MODEL_VERDICT_DIR="$SCR/verdicts8"; mkdir -p "$PA_MODEL_VERDICT_DIR"  # case 6's dead kgzclaude-x verdict must not skip the probe
  ( export PATH="$FAKEBIN8:$PATH"; BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs8" LANE_CHAINS="$SCR/chains.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
  grep -qa "probe failed/rate-limited" "$SCR/logs8/lane.status" || { echo "FAIL: 8a: lane did not log the probe failure (see $SCR/logs8/lane.status)"; exit 1; }
  c8=$(pa model-cap --cap kgzclaude-default 2>/dev/null)
  [ "$c8" = 3 ] || { echo "FAIL: 8b: plain probe failure shed capacity (kgzclaude-default cap '$c8', want default 3)"; exit 1; }
  pa model-cap --list 2>/dev/null | grep -q '"kgzclaude-default"' && { echo "FAIL: 8c: plain probe failure learned a kgzclaude-default row"; exit 1; }
  exit 0  # the trailing && short-circuit above returns 1 when the assert PASSES
) || fail "8: plain probe failure must keep the cap (see the FAIL line above)"
ok "plain probe failure (no rate-limit evidence) does not drop the claimed pool"

# --- can-fail proof: dclaude-swe2 cap 1, two parallel --take => exactly one succeeds ----------
pa model-cap --set dclaude-swe2 1 >/dev/null 2>&1
( pa model-cap --take dclaude-swe2 >"$SCR/p1.out" 2>/dev/null; echo $? > "$SCR/p1.rc" ) &
( pa model-cap --take dclaude-swe2 >"$SCR/p2.out" 2>/dev/null; echo $? > "$SCR/p2.rc" ) &
wait
r1=$(cat "$SCR/p1.rc"); r2=$(cat "$SCR/p2.rc")
wins=0; [ "$r1" = 0 ] && wins=$((wins + 1)); [ "$r2" = 0 ] && wins=$((wins + 1))
[ $wins -eq 1 ] || fail "swe2: expected exactly one winner at cap 1, got rcs $r1,$r2"
rm -rf "$SLOTS"/dclaude-swe2.* 2>/dev/null
# discrimination check: at cap 2 BOTH must win (a check that cannot fail would also pass here)
pa model-cap --set dclaude-swe2 2 >/dev/null 2>&1
( pa model-cap --take dclaude-swe2 >/dev/null 2>&1; echo $? > "$SCR/q1.rc" ) &
( pa model-cap --take dclaude-swe2 >/dev/null 2>&1; echo $? > "$SCR/q2.rc" ) &
wait
[ "$(cat "$SCR/q1.rc")" = 0 ] && [ "$(cat "$SCR/q2.rc")" = 0 ] || fail "swe2: at cap 2 both takes should win (rcs $(cat "$SCR/q1.rc"),$(cat "$SCR/q2.rc"))"
rm -rf "$SLOTS"/dclaude-swe2.* 2>/dev/null
ok "can-fail: dclaude-swe2 cap 1 => exactly one of two parallel takes wins; cap 2 => both win"

# --- case 9 (spec numbering: the file's landed cases 7/8 came later): free stack progress is a sub-worker, never the launching hop (failover-worker-attribution D13) ---
# Real lane.sh + real task_telemetry.py on a scratch ledger, post-failover shape: hop 1 (agy) launched the run,
# hop 2 (zclaude) now serves the turn, and the run still carries hop 1's env (a shell-launched lane).
for v in $(env | sed -n 's/^\(PA_WORKER_[A-Z_]*\|PA_ROUTING_[A-Z_]*\)=.*/\1/p'); do unset "$v"; done
TID="vi-0e2e5ab0c0de"
TT="$REPO/projects/voice-inbox/scripts/task_telemetry.py"
python - "$PA_HOME" "$REPO/projects/voice-inbox/src/ledger.ts" "$TID" <<'PY' || fail "9pre: ledger seed"
import os, re, sqlite3, sys
from datetime import datetime, timezone
home, ledger_ts, tid = sys.argv[1:4]
src = open(ledger_ts, encoding="utf-8").read()
schema = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", src, re.S).group(1)
version = int(re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);", src).group(1))
os.makedirs(os.path.join(home, "voice-inbox"), exist_ok=True)
conn = sqlite3.connect(os.path.join(home, "voice-inbox", "ledger.sqlite"))
conn.execute("PRAGMA journal_mode = WAL")
conn.executescript(schema)
conn.execute(f"PRAGMA user_version = {version}")
now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
conn.execute("INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
             " VALUES ('t-42', 42, -1001234567890, 'Operator', ?)", (now,))
conn.execute("INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at,"
             " updated_at, conversation_id) VALUES (?, 't-42', 'text', NULL, 'lane e2e', 'routed', ?, ?, ?)",
             (tid, now, now, tid))
conn.commit()
conn.close()
PY
HOP1=(PA_WORKER_RESOURCE=topic--100_29-th8 PA_WORKER_DISPATCH_ID=aaaaaaaaaaa1 PA_WORKER_CLI=agy PA_WORKER_MODEL=gemini-x PA_WORKER_EFFORT=high)
HOP2=(PA_WORKER_RESOURCE=topic--100_29-th8 PA_WORKER_DISPATCH_ID=bbbbbbbbbbb2 PA_WORKER_CLI=zclaude PA_WORKER_EFFORT=medium PA_ROUTING_FAILOVERS=1 PA_ROUTING_HOP_FROM=agy)
env "${HOP1[@]}" python "$TT" start --task "$TID" >/dev/null || fail "9pre: hop-1 start"
env "${HOP2[@]}" python "$TT" start --task "$TID" >/dev/null || fail "9pre: hop-2 start (failover)"
printf 'BUILDERS="kgzclaude:e2e"\nVERIFIERS="kgzclaude:e2e"\n' > "$SCR/chains7.sh"
mkdir -p "$SCR/verdicts7"; rm -rf "$SCR/logs7"
( export "${HOP1[@]}" LANE_TASK_ID="$TID" PA_MODEL_VERDICT_DIR="$SCR/verdicts7" PATH="$FAKEBIN:$PATH"
  BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs7" LANE_CHAINS="$SCR/chains7.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks" bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qaE "END +zz-wpd-noop" "$SCR/logs7/lane.status" || fail "9a: lane did not END (see $SCR/logs7/lane.status)"
ART="$REPO/scratch/lane-sub-worker-e2e-task.json"
python - "$PA_HOME/voice-inbox/ledger.sqlite" "$TID" "logs7" "$ART" <<'PY' || fail "9b-9d: see the FAIL lines above"
import json, sqlite3, sys
db, tid, run, out = sys.argv[1:5]
c = sqlite3.connect(db)
c.row_factory = sqlite3.Row
row = dict(c.execute("SELECT * FROM tasks WHERE task_id = ?", (tid,)).fetchone())
evs = [dict(r) for r in c.execute(
    "SELECT event_id, kind, ts, payload_json FROM events WHERE task_id = ? ORDER BY event_id", (tid,))]
for e in evs:
    e["payload"] = json.loads(e.pop("payload_json") or "{}")
task = {k: row[k] for k in ("task_id", "state", "source", "created_at", "updated_at",
                             "worker_cli", "worker_model", "worker_effort")}
task["events"] = evs
with open(out, "w", encoding="utf-8") as fh:
    json.dump(task, fh)
print("# e2e-artifact " + out)
errs = []
ident = (row["worker_cli"], row["worker_dispatch_id"], row["router_failovers"])
if ident != ("zclaude", "bbbbbbbbbbb2", 1):
    errs.append("9b: row re-stamped by the run: %r" % (ident,))
sw = [(e["payload"]["worker_switch"]["from"], e["payload"]["worker_switch"]["to"])
      for e in evs if "worker_switch" in e["payload"]]
if sw != [("agy", "zclaude")]:
    errs.append("9c: worker_switch lines %r (want only agy->zclaude)" % (sw,))
want = [
    {"step": "Building: the background build lane has started working through its queue.", "sub_worker": {"run": run}},
    {"step": "Building: zz wpd noop is underway on the background build lane.", "sub_worker": {"run": run, "cli": "kgzclaude"}},
    {"step": "Building: zz wpd noop finished on the background lane.", "sub_worker": {"run": run, "cli": "kgzclaude"}},
    # WP-H (uniform lane lines, 2026-11-05): the terminal line is run-level —
    # it carries the LAST candidate that held work, never the bare run id.
    {"step": "All queued background work has finished.", "sub_worker": {"run": run, "cli": "kgzclaude"}},
]
if len(evs) != 7 or [e["payload"] for e in evs[3:]] != want:
    errs.append("9d: run lines %r" % ([e["payload"] for e in evs],))
for line in errs:
    print("FAIL: " + line)
sys.exit(1 if errs else 0)
PY
ok "free stack progress: sub_worker on every run line, no worker key; row and worker_switch untouched (D13 E2E)"

# --- case 10 (uniform lane lines WP-H 2026-11-05): a run where NOTHING won — every candidate
# skipped. The terminal line carries the compact skipped summary (last 3), and the start line
# (no candidate evidence yet) stays payload-empty — never a fabricated candidate.
TID10="vi-0e2e5ab0c0df"
python - "$PA_HOME" "$REPO/projects/voice-inbox/src/ledger.ts" "$TID10" <<'PY' || fail "10pre: ledger seed"
import os, re, sqlite3, sys
from datetime import datetime, timezone
home, ledger_ts, tid = sys.argv[1:4]
src = open(ledger_ts, encoding="utf-8").read()
schema = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", src, re.S).group(1)
version = int(re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);", src).group(1))
os.makedirs(os.path.join(home, "voice-inbox"), exist_ok=True)
conn = sqlite3.connect(os.path.join(home, "voice-inbox", "ledger.sqlite"))
conn.execute("PRAGMA journal_mode = WAL")
conn.executescript(schema)
conn.execute(f"PRAGMA user_version = {version}")
now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
conn.execute("INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
             " VALUES ('t-42', 42, -1001234567890, 'Operator', ?)", (now,))
conn.execute("INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at,"
             " updated_at, conversation_id) VALUES (?, 't-42', 'text', NULL, 'lane e2e', 'running', ?, ?, ?)",
             (tid, now, now, tid))
conn.commit()
conn.close()
PY
mkdir -p "$SCR/fakebin10"
printf '@echo off\r\necho hello, not the probe reply\r\n' > "$SCR/fakebin10/kgzclaude.cmd"
FAKEBIN10=$(cd "$SCR/fakebin10" && pwd)
rm -rf "$SCR/logs10"; mkdir -p "$SCR/verdicts10"
( export PATH="$FAKEBIN10:$PATH" LANE_TASK_ID="$TID10" PA_MODEL_VERDICT_DIR="$SCR/verdicts10" \
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs10" LANE_CHAINS="$SCR/chains.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks"
  bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qa "probe failed/rate-limited" "$SCR/logs10/lane.status" || fail "10a: candidate was not skipped (see $SCR/logs10/lane.status)"
grep -qa "ESCALATE zz-wpd-noop" "$SCR/logs10/lane.status" || fail "10b: run did not escalate (see $SCR/logs10/lane.status)"
python - "$PA_HOME/voice-inbox/ledger.sqlite" "$TID10" <<'PY' || fail "10c: see the FAIL lines above"
import json, sqlite3, sys
db, tid = sys.argv[1:3]
c = sqlite3.connect(db)
evs = [json.loads(r[0] or "{}") for r in c.execute(
    "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' ORDER BY event_id", (tid,))]
errs = []
want = [
    # start: no candidate evidence yet — the payload stays run-only (fail-safe).
    {"step": "Building: the background build lane has started working through its queue.",
     "sub_worker": {"run": "logs10"}},
    # first skip: the skip is already evidence — it rides the line.
    {"step": "Building: the first free helper is busy or rate-limited, trying the next one.",
     "sub_worker": {"run": "logs10", "skipped": ["kgzclaude/x"]}},
    {"step": "Stuck: zz wpd noop could not get free capacity — every free helper is rate-limited or down. Flagged for a different approach.",
     "sub_worker": {"run": "logs10", "skipped": ["kgzclaude/x"]}},
    # audit-fix wave AF-13: an escalated lane.sh run no longer posts "All queued background work has finished."
]
if len(evs) != len(want):
    errs.append("10c-1: want %d progress events, got %r" % (len(want), evs))
for i, (got, exp) in enumerate(zip(evs, want)):
    if got != exp:
        errs.append("10c-%d: event %d %r != %r" % (i + 2, i, got, exp))
for line in errs:
    print("FAIL: " + line)
sys.exit(1 if errs else 0)
PY
ok "uniform lane lines: start line stays payload-empty, terminal carries the skipped summary (WP-H)"

# --- case 11 (uniform lane lines F1, 2026-11-05): an UNBOUND run (LANE_TASK_ID unset) that was
# ADOPTED (async-escalation-router wrote laneId->turn into $PA_HOME/lane-adoption.jsonl) reports
# its progress lines into the ADOPTED turn. laneId is the FIRST key on every line; the LAST
# matching line wins (the decoy earlier line pins latest-wins — the decoy names a never-seeded
# turn id, so a head-instead-of-tail reader delivers into a dead task and fails here). No store
# entry => the line is dropped exactly as before (fail-safe, never a fabricated destination).
# RED before the lane edit: unbound emit_step returned 0 and no telemetry line was written.
TID11A="vi-0e2e5ab0c0e0"; TID11B="vi-0e2e5ab0c0e1"; TID11C="vi-0e2e5ab0c0e2"
python - "$PA_HOME" "$REPO/projects/voice-inbox/src/ledger.ts" "$TID11A" "$TID11B" "$TID11C" <<'PY' || fail "11pre: ledger seed"
import os, re, sqlite3, sys
from datetime import datetime, timezone
home, ledger_ts, tids = sys.argv[1], sys.argv[2], sys.argv[3:]
src = open(ledger_ts, encoding="utf-8").read()
schema = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", src, re.S).group(1)
version = int(re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);", src).group(1))
os.makedirs(os.path.join(home, "voice-inbox"), exist_ok=True)
conn = sqlite3.connect(os.path.join(home, "voice-inbox", "ledger.sqlite"))
conn.execute("PRAGMA journal_mode = WAL")
conn.executescript(schema)
conn.execute(f"PRAGMA user_version = {version}")
now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
conn.execute("INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
             " VALUES ('t-42', 42, -1001234567890, 'Operator', ?)", (now,))
for tid in tids:
    conn.execute("INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at,"
                 " updated_at, conversation_id) VALUES (?, 't-42', 'text', NULL, 'lane e2e', 'running', ?, ?, ?)",
                 (tid, now, now, tid))
conn.commit()
conn.close()
PY
adopt_line() { # $1 laneId, $2 taskId — one adoption-store line (lane-adoption-state.ts's exact shape)
  printf '{"laneId":"%s","taskId":"%s","conversation":"0_0","startedAt":"2026-11-05T10:00:00.000Z","adoptedAt":"2026-11-05T10:00:01.000Z","refId":"s-000000000001"}\n' "$1" "$2"
}
ADOPT="$PA_HOME/lane-adoption.jsonl"
{ adopt_line logs11a "vi-00000000dead"; adopt_line logs11a "$TID11A"
  adopt_line logs11b "vi-00000000dead"; adopt_line logs11b "$TID11B"; } > "$ADOPT"
rm -rf "$SCR/logs11a" "$SCR/logs11b" "$SCR/logs11c"; mkdir -p "$SCR/verdicts11"
( export PATH="$FAKEBIN10:$PATH" PA_MODEL_VERDICT_DIR="$SCR/verdicts11" \
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs11a" LANE_CHAINS="$SCR/chains.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks"
  bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qa "ESCALATE zz-wpd-noop" "$SCR/logs11a/lane.status" || fail "11a: unbound lane.sh did not run to escalate (see $SCR/logs11a/lane.status)"
( export PATH="$FAKEBIN10:$PATH" PA_MODEL_VERDICT_DIR="$SCR/verdicts11" \
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs11b" LANE_CHAINS="$SCR/chains.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks"
  bash "$REPO/pa/scripts/free-stack/lane-v2.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qa "ESCALATE zz-wpd-noop" "$SCR/logs11b/lane.status" || fail "11b: unbound lane-v2.sh did not run to escalate (see $SCR/logs11b/lane.status)"
( export PATH="$FAKEBIN10:$PATH" PA_MODEL_VERDICT_DIR="$SCR/verdicts11" \
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$SCR/logs11c" LANE_CHAINS="$SCR/chains.sh" \
    LANE_FILELOCK_DIR="$SCR/filelocks"
  bash "$REPO/pa/scripts/free-stack/lane.sh" "$SCR/queue.txt" >/dev/null 2>&1 )
grep -qa "ESCALATE zz-wpd-noop" "$SCR/logs11c/lane.status" || fail "11c: fail-safe run did not escalate (see $SCR/logs11c/lane.status)"
python - "$PA_HOME/voice-inbox/ledger.sqlite" "$TID11A" "$TID11B" "$TID11C" <<'PY' || fail "11d: see the FAIL lines above"
import json, sqlite3, sys
db, tid_a, tid_b, tid_c = sys.argv[1:5]
c = sqlite3.connect(db)
def evs(tid):
    return [json.loads(r[0] or "{}") for r in c.execute(
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' ORDER BY event_id", (tid,))]
errs = []
stuck = {"step": "Stuck: zz wpd noop could not get free capacity — every free helper is rate-limited or down. Flagged for a different approach.",
         "sub_worker": {"run": "", "skipped": ["kgzclaude/x"]}}
want_a = [
    {"step": "Building: the background build lane has started working through its queue.", "sub_worker": {"run": "logs11a"}},
    {"step": "Building: the first free helper is busy or rate-limited, trying the next one.", "sub_worker": {"run": "logs11a", "skipped": ["kgzclaude/x"]}},
    dict(stuck, sub_worker={"run": "logs11a", "skipped": ["kgzclaude/x"]}),
    # audit-fix wave AF-13: an escalated lane.sh run no longer posts "All queued background work has finished."
]
got_a = evs(tid_a)
if got_a != want_a:
    errs.append("11d-1: adopted lane.sh lines %r != %r" % (got_a, want_a))
want_b = [
    dict(stuck, sub_worker={"run": "logs11b", "skipped": ["kgzclaude/x"]}),
    # audit-fix wave AF-13: an escalated lane-v2.sh run no longer posts "All queued background work has finished."
]
got_b = evs(tid_b)
if got_b != want_b:
    errs.append("11d-2: adopted lane-v2.sh lines %r != %r" % (got_b, want_b))
got_c = evs(tid_c)
if got_c != []:
    errs.append("11d-3: the no-adoption run must stay silent (got %r)" % (got_c,))
for line in errs:
    print("FAIL: " + line)
sys.exit(1 if errs else 0)
PY
ok "adopted unbound run reports into the adopted turn (lane.sh + lane-v2.sh, latest line wins); no store entry stays silent (F1)"

rm -rf "$SCR" 2>/dev/null
echo "# pass $PASS"
echo "ALL TESTS PASSED"
exit 0
