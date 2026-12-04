#!/usr/bin/env bash
# E2E gate for the free-stack cross-lane source-file lock (filelock.sh).
# The can-fail case is t3: a lock held by a LIVE process must be refused.
# Run: bash pa/scripts/free-stack/test-filelock.sh   (exit 0 = PASS)
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
REPO="$(cygpath -m "$REPO" 2>/dev/null || printf '%s' "$REPO")"
LANE="$REPO/pa/scripts/free-stack"
TD="${PA_TEST_TMP_DIR:-$(mktemp -d)}"
mkdir -p "$TD/briefs" "$TD/logs" "$TD/locks"
export BRIEFS_DIR="$TD/briefs" BRIEFS="$TD/briefs" LANE_FILELOCK_DIR="$TD/locks" LANE_LOG_DIR="$TD/logs"
# shellcheck disable=SC1091
. "$LANE/filelock.sh"
fail() { echo "FILELOCK TESTS: FAIL -- $1"; exit 1; }
F="$REPO/projects/voice-inbox/public/app.js"
D="$LANE_FILELOCK_DIR/$(lockkey "$F")"

# t1: a brief with no FILES lines holds zero locks and never blocks
printf 'brief with no FILES line\n' > "$BRIEFS_DIR/nofiles.md"
acquire_file_locks nofiles || fail "brief without FILES: must not block"
[ -z "$FILELOCKS" ] || fail "brief without FILES: must hold zero locks"

# t2: fresh acquire on a declared file
printf 'FILES: %s\n' "$F" > "$BRIEFS_DIR/b1.md"
acquire_file_locks b1 || fail "acquire on a free file failed"
[ -n "$FILELOCKS" ] || fail "acquire held no lock dirs"

# t3 (can-fail proof, reworked 2026-10-28): a SAME-SHELL re-acquire is self-reentrancy
# (the hold spans the whole candidate loop) and must SUCCEED
acquire_file_locks b1 || fail "same-shell re-acquire must succeed (self-reentrancy)"
[ -n "$FILELOCKS" ] || fail "reentrant acquire held no lock dirs"

# the refusal case is CROSS-PROCESS: a second LIVE bash must be REFUSED, with BLOCKING_FILE set
out=$(bash -c '. "$0/filelock.sh"; if acquire_file_locks b1; then echo STOLEN; else echo "REFUSED $BLOCKING_FILE"; fi' "$LANE")
[ "$out" = "REFUSED $F" ] || fail "second lane got: $out (need: REFUSED $F)"

# t4: a stale lock (dead owner pid) is stolen
echo 499999999 > "$D/pid"
acquire_file_locks b1 || fail "stale lock (dead pid) was not stolen"

# t5: release really frees
release_file_locks
[ ! -d "$D" ] || fail "release left the lock dir behind"
acquire_file_locks b1 || fail "re-acquire after release failed"
release_file_locks

# t6: two simulated lanes race on one fresh file; exactly one may win.
# Racers are SEPARATE bash processes, not subshells: $$ inside a subshell is
# the parent's pid, so both racers would write the same owner pid and the
# lock's self-reentrancy check would admit both. Holders also STAY ALIVE
# while the loser contends: pid-liveness theft (t4) is correct for a DEAD
# holder, so an instant-exit holder makes this flaky.
rm -rf "$LANE_FILELOCK_DIR"; mkdir -p "$LANE_FILELOCK_DIR"; rm -f "$TD/r1" "$TD/r2"
( bash -c '. "$0/filelock.sh"; acquire_file_locks b1 && echo WIN > "$1/r1"; sleep 2; release_file_locks' "$LANE" "$TD" ) &
( bash -c '. "$0/filelock.sh"; sleep 0.5; acquire_file_locks b1 && echo WIN > "$1/r2"; sleep 2; release_file_locks' "$LANE" "$TD" ) &
wait
wins=$(cat "$TD/r1" "$TD/r2" 2>/dev/null | wc -l)
[ "$wins" = 1 ] || fail "race produced $wins winners (need exactly 1)"

# t7: encoding gate -- all four files must decode as UTF-8; the two NEW files
# must additionally be pure ASCII with no double-encoded (mojibake) sequences.
# lane-v2.sh contains PRE-EXISTING double-encoded em dashes in old log strings;
# they are out of scope and must NOT fail this gate.
python - "$LANE/lane.sh" "$LANE/lane-v2.sh" "$LANE/filelock.sh" "$LANE/test-filelock.sh" <<'EOF'
import sys
for p in sys.argv[1:]:
    b = open(p, 'rb').read()
    b.decode('utf-8')
    if p.endswith('filelock.sh') or p.endswith('test-filelock.sh'):
        assert b'\xc3\xa2' not in b, 'double-encoded text in ' + p
        assert max(b) < 128, 'non-ASCII byte in ' + p
print('encoding gate ok')
EOF
[ $? = 0 ] || fail "encoding gate failed"

if [ -n "${PA_TEST_TMP_DIR:-}" ]; then
  echo "FILELOCK TESTS: PASS (tmp kept at $TD)"
else
  rm -rf "$TD"
  echo "FILELOCK TESTS: PASS"
fi
exit 0
